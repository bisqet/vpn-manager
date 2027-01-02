import { describe, expect, test, beforeAll } from "bun:test";
import { Database } from "bun:sqlite";
import { migrate } from "../db/migrate";
import { encryptVpnPassword } from "../crypto/vpnSecret";
import { buildAdoptExistingPairFixture } from "./adoptExistingPairFixture";
import { renderEntryRelayFiles, renderExitRelayFiles } from "./renderRelayBundle";
import { encryptRelaySecrets } from "./relaySecretsCrypto";
import { applyRelayPair } from "./relayApply";
import {
  mockRemoteFetchStdout,
  mockSidecarReloadExecResponse,
  mockSidecarStampProbeResponse,
} from "./relayRemoteMock";
import type { SshExecFn } from "../vpn/sshExec";

const masterKey = crypto.getRandomValues(new Uint8Array(32));

describe("applyRelayPair legacy exit sidecar reload", () => {
  let db: Database;
  let exitFiles: Record<string, string>;
  let entryFiles: Record<string, string>;
  const phaseScripts: string[] = [];
  const sidecarUploads: Record<string, string> = {};
  const recordSidecarSftpUpload = async (
    _conn: unknown,
    files: { remotePath: string; content: string }[],
  ) => {
    for (const f of files) sidecarUploads[f.remotePath] = f.content;
  };

  beforeAll(async () => {
    const fixture = buildAdoptExistingPairFixture();
    const { config, secrets, exitFiles: adoptedExit, dockerProbeStdout } = fixture;
    const dockerProbe = JSON.parse(dockerProbeStdout) as {
      sidecar: Record<string, { configPath?: string; config?: string }>;
    };
    const dbConfig = structuredClone(config);
    if (dbConfig.adoption) {
      dbConfig.adoption = { ...dbConfig.adoption, skipExitSubsPipeline: false };
    }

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
      `INSERT INTO relay_pairs (name, entry_profile_id, exit_profile_id, config_json, secrets_ciphertext, secrets_nonce, apply_status, last_apply_at)
       VALUES ('legacy', 1, 2, ?, ?, ?, 'applied', '2020-01-01T00:00:00Z')`,
    ).run(JSON.stringify(dbConfig), enc.ciphertext, enc.nonce);

    entryFiles = renderEntryRelayFiles(config, secrets).files;
    const renderedExit = renderExitRelayFiles(config, secrets).files;
    exitFiles = {
      ...renderedExit,
      ...adoptedExit,
      "/etc/vpn-relay/backbone.active": "v6\n",
      "/etc/vpn-relay/rathole-client.toml": renderedExit["/etc/vpn-relay/rathole-client.v6.toml"]!,
      "/usr/local/sbin/vpn-relay-reload-sidecars.sh": "#!/bin/bash\ntrue\n",
    };
    for (const slot of Object.values(dockerProbe.sidecar)) {
      if (slot.configPath && slot.config) {
        exitFiles[slot.configPath] = slot.config;
      }
    }
  });

  test("legacy exit hy2 config change runs vpn-relay-reload-sidecars.sh", async () => {
    phaseScripts.length = 0;
    for (const k of Object.keys(sidecarUploads)) delete sidecarUploads[k];
    const hy2Path = "/root/test-hy2/config.yaml";
    const hy2Base = exitFiles[hy2Path];
    if (!hy2Base) throw new Error("fixture missing legacy hy2 config on host");
    const mutatedExit = {
      ...exitFiles,
      [hy2Path]: `${hy2Base}\n# drift-marker\n`,
    };
    const sshExec: SshExecFn = async ({ host, remoteScript }) => {
      phaseScripts.push(remoteScript);
      if (remoteScript.includes("owner.json")) return { code: 0, stdout: "{}", stderr: "" };
      const sidecarProbe = mockSidecarStampProbeResponse(remoteScript);
      if (sidecarProbe) return sidecarProbe;
      const sidecarReload = mockSidecarReloadExecResponse(remoteScript, sidecarUploads);
      if (sidecarReload) return sidecarReload;
      if (remoteScript.includes("sha256sum") && remoteScript.includes(".vpnmgr-tmp-")) {
        return { code: 0, stdout: "", stderr: "" };
      }
      if (remoteScript.includes("___META___")) return { code: 0, stdout: "", stderr: "" };
      const files = host === "entry.test" ? entryFiles : mutatedExit;
      return { code: 0, stdout: mockRemoteFetchStdout(remoteScript, files), stderr: "" };
    };

    await applyRelayPair({
      db,
      masterKey,
      relayPairId: 1,
      sshExec,
      sftpUpload: recordSidecarSftpUpload,
    });
    const reloadHit = phaseScripts.some(
      (s) => s.includes("vpn-relay-reload-sidecars.sh") && !s.includes("vpn-relay-reload-sidecars-p"),
    );
    expect(reloadHit).toBe(true);
  });

  test("legacy docker hy2 config drift reports the executed hy2 restart in unitRuntime", async () => {
    phaseScripts.length = 0;
    for (const k of Object.keys(sidecarUploads)) delete sidecarUploads[k];
    const hy2Path = "/root/test-hy2/config.yaml";
    const hy2Base = exitFiles[hy2Path];
    if (!hy2Base) throw new Error("fixture missing legacy hy2 config on host");
    const mutatedExit = {
      ...exitFiles,
      [hy2Path]: `${hy2Base}\n# drift-marker\n`,
    };
    const sshExec: SshExecFn = async ({ host, remoteScript }) => {
      phaseScripts.push(remoteScript);
      if (remoteScript.includes("owner.json")) return { code: 0, stdout: "{}", stderr: "" };
      const sidecarProbe = mockSidecarStampProbeResponse(remoteScript);
      if (sidecarProbe) return sidecarProbe;
      const sidecarReload = mockSidecarReloadExecResponse(remoteScript, sidecarUploads);
      if (sidecarReload) return sidecarReload;
      if (remoteScript.includes("sha256sum") && remoteScript.includes(".vpnmgr-tmp-")) {
        return { code: 0, stdout: "", stderr: "" };
      }
      if (remoteScript.includes("___META___")) return { code: 0, stdout: "", stderr: "" };
      const files = host === "entry.test" ? entryFiles : mutatedExit;
      return { code: 0, stdout: mockRemoteFetchStdout(remoteScript, files), stderr: "" };
    };

    const prevDocker = process.env.RELAY_E2E_LOCAL_XRAY;
    process.env.RELAY_E2E_LOCAL_XRAY = "1";
    try {
      const result = await applyRelayPair({
        db,
        masterKey,
        relayPairId: 1,
        sshExec,
        sftpUpload: recordSidecarSftpUpload,
      });
      const hy2Restart = (result.unitRuntime ?? []).find(
        (d) => d.unit === "test-hy2.service" && d.action === "restart",
      );
      expect(hy2Restart).toBeDefined();
    } finally {
      if (prevDocker === undefined) delete process.env.RELAY_E2E_LOCAL_XRAY;
      else process.env.RELAY_E2E_LOCAL_XRAY = prevDocker;
    }
  });
});