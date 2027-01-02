import { describe, expect, test, beforeAll } from "bun:test";
import { Database } from "bun:sqlite";
import { migrate } from "../db/migrate";
import { encryptVpnPassword } from "../crypto/vpnSecret";
import { buildAdoptExistingPairFixture } from "./adoptExistingPairFixture";
import { renderEntryRelayFiles, renderExitRelayFiles } from "./renderRelayBundle";
import { encryptRelaySecrets } from "./relaySecretsCrypto";
import { withDefaultRelayConfig } from "./defaults";
import { applyRelayPair } from "./relayApply";
import {
  mockRemoteFetchStdout,
  mockSidecarReloadExecResponse,
  mockSidecarStampProbeResponse,
} from "./relayRemoteMock";
import type { SshExecFn } from "../vpn/sshExec";

const masterKey = crypto.getRandomValues(new Uint8Array(32));

describe("applyRelayPair idempotent", () => {
  let db: Database;
  let sshExec: SshExecFn;
  let entryFiles: Record<string, string>;
  let exitFiles: Record<string, string>;
  let uploadCount = 0;
  let phaseScripts: string[] = [];

  const sidecarUploads: Record<string, string> = {};
  const recordSidecarSftpUpload = async (
    _conn: unknown,
    files: { remotePath: string; content: string }[],
  ) => {
    for (const f of files) sidecarUploads[f.remotePath] = f.content;
  };

  const makeMockSshExec = (
    entryMap: Record<string, string>,
    exitMap: Record<string, string>,
  ): SshExecFn => {
    return async ({ host, remoteScript }) => {
      phaseScripts.push(remoteScript);
      if (remoteScript.includes("owner.json")) {
        return { code: 0, stdout: "{}", stderr: "" };
      }
      const sidecarProbe = mockSidecarStampProbeResponse(remoteScript);
      if (sidecarProbe) return sidecarProbe;
      const sidecarReload = mockSidecarReloadExecResponse(remoteScript, sidecarUploads);
      if (sidecarReload) return sidecarReload;
      if (remoteScript.includes("sha256sum") && remoteScript.includes(".vpnmgr-tmp-")) {
        uploadCount += 1;
        return { code: 0, stdout: "", stderr: "" };
      }
      if (remoteScript.includes("___META___")) {
        return { code: 0, stdout: "", stderr: "" };
      }
      const files = host === "entry.test" ? entryMap : exitMap;
      return { code: 0, stdout: mockRemoteFetchStdout(remoteScript, files), stderr: "" };
    };
  };

  beforeAll(async () => {
    const { config, secrets } = buildAdoptExistingPairFixture();
    db = new Database(":memory:");
    migrate(db);
    const sshEnc = await encryptVpnPassword(masterKey, "pw");
    for (const label of ["entry", "exit"]) {
      db.query(
        `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce, operational_status)
         VALUES (?, ?, 22, 'root', ?, ?, 'working')`,
      ).run(label, `${label}.test`, sshEnc.ciphertext, sshEnc.nonce);
    }
    const enc = await encryptRelaySecrets(masterKey, secrets);
    db.query(
      `INSERT INTO relay_pairs (name, entry_profile_id, exit_profile_id, config_json, secrets_ciphertext, secrets_nonce, apply_status)
       VALUES ('pair', 1, 2, ?, ?, ?, 'draft')`,
    ).run(JSON.stringify(withDefaultRelayConfig(config)), enc.ciphertext, enc.nonce);

    entryFiles = renderEntryRelayFiles(config, secrets).files;
    const renderedExit = renderExitRelayFiles(config, secrets).files;
    exitFiles = {
      ...renderedExit,
      "/etc/vpn-relay/backbone.active": "v6\n",
      "/etc/vpn-relay/rathole-client.toml": renderedExit["/etc/vpn-relay/rathole-client.v6.toml"]!,
    };
    sshExec = makeMockSshExec(entryFiles, exitFiles);
  });

  test("exit preflight failure does not upload to entry", async () => {
    uploadCount = 0;
    const staleEntry = {
      ...entryFiles,
      "/etc/vpn-relay/rathole-server.toml": "# stale-on-host\n",
    };
    const failExec: SshExecFn = async ({ remoteScript, host }) => {
      if (remoteScript.includes("owner.json")) {
        return { code: 0, stdout: "{}", stderr: "" };
      }
      if (host === "exit.test" && remoteScript.includes("command -v rathole")) {
        return { code: 1, stdout: "", stderr: "simulated exit preflight failure" };
      }
      const sidecarProbe = mockSidecarStampProbeResponse(remoteScript);
      if (sidecarProbe) return sidecarProbe;
      const sidecarReload = mockSidecarReloadExecResponse(remoteScript, sidecarUploads);
      if (sidecarReload) return sidecarReload;
      if (remoteScript.includes("sha256sum") && remoteScript.includes(".vpnmgr-tmp-")) {
        uploadCount += 1;
        return { code: 0, stdout: "", stderr: "" };
      }
      if (remoteScript.includes("___META___")) {
        return { code: 0, stdout: "", stderr: "" };
      }
      const files = host === "entry.test" ? staleEntry : exitFiles;
      return { code: 0, stdout: mockRemoteFetchStdout(remoteScript, files), stderr: "" };
    };
    await expect(applyRelayPair({ db, masterKey, relayPairId: 1, sshExec: failExec })).rejects.toThrow(
      /exit preflight/,
    );
    expect(uploadCount).toBe(0);
  });

  test("noop when host files match render", async () => {
    uploadCount = 0;
    phaseScripts = [];
    const result = await applyRelayPair({
      db,
      masterKey,
      relayPairId: 1,
      sshExec,
      sftpUpload: recordSidecarSftpUpload,
    });
    expect(result.noop).toBe(true);
    expect(result.backupStamp).toBeNull();
    expect(uploadCount).toBe(0);
    expect(phaseScripts.some((s) => s.includes("systemctl restart"))).toBe(false);
  });

  test("syncs stale exit active rathole-client.toml and retires legacy vpn-fast", async () => {
    uploadCount = 0;
    phaseScripts = [];
    const staleActiveExit = {
      ...exitFiles,
      "/etc/vpn-relay/backbone.active": "v4\n",
      "/etc/vpn-relay/rathole-client.toml": "[client]\n",
    };
    const result = await applyRelayPair({
      db,
      masterKey,
      relayPairId: 1,
      sshExec: makeMockSshExec(entryFiles, staleActiveExit),
      sftpUpload: recordSidecarSftpUpload,
    });
    expect(result.noop).toBeUndefined();
    expect(result.backupStamp).toBeTruthy();
    expect(uploadCount).toBe(0);
    expect(phaseScripts.some((s) => s.includes("copy_if_diff /etc/vpn-relay/rathole-client.$cur.toml /etc/vpn-relay/rathole-client.toml"))).toBe(true);
    expect(phaseScripts.some((s) => s.includes("systemctl restart 'vpn-relay.service'"))).toBe(true);
    expect(phaseScripts.some((s) => s.includes("systemctl stop 'vpn-fast.service'"))).toBe(true);
    expect(phaseScripts.some((s) => s.includes("rm -f '/etc/vpn-relay/fast.json'"))).toBe(true);
  });

  test("force: true syncs active exit stack even when all files match", async () => {
    uploadCount = 0;
    phaseScripts = [];
    const result = await applyRelayPair({
      db,
      masterKey,
      relayPairId: 1,
      sshExec,
      sftpUpload: recordSidecarSftpUpload,
      force: true,
    });
    expect(result.noop).toBeUndefined();
    expect(result.backupStamp).toBeTruthy();
    expect(uploadCount).toBe(0);
    expect(phaseScripts.some((s) => s.includes("systemctl restart 'vpn-relay.service'"))).toBe(true);
    expect(phaseScripts.some((s) => s.includes("systemctl stop 'vpn-fast.service'"))).toBe(true);
  });
});
