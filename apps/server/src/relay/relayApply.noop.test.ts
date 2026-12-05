import { describe, expect, test, beforeAll } from "bun:test";
import { Database } from "bun:sqlite";
import { migrate } from "../db/migrate";
import { encryptVpnPassword } from "../crypto/vpnSecret";
import { buildAdoptExistingPairFixture } from "./adoptExistingPairFixture";
import { renderEntryRelayFiles, renderExitRelayFiles } from "./renderRelayBundle";
import { encryptRelaySecrets } from "./relaySecretsCrypto";
import { withDefaultRelayConfig } from "./defaults";
import { applyRelayPair } from "./relayApply";
import type { SshExecFn } from "../vpn/sshExec";

const masterKey = crypto.getRandomValues(new Uint8Array(32));

describe("applyRelayPair idempotent", () => {
  let db: Database;
  let sshExec: SshExecFn;
  let remoteFiles: Record<string, string>;
  let uploadCount = 0;
  let phaseScripts: string[] = [];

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

    remoteFiles = {
      ...renderEntryRelayFiles(config, secrets).files,
      ...renderExitRelayFiles(config, secrets).files,
    };
    const mockFetchStdout = (script: string, files: Record<string, string>) => {
      const out: string[] = [];
      for (const line of script.split("\n")) {
        const m = line.match(/if \[ -f '([^']+)' \]/);
        if (!m) continue;
        const p = m[1]!;
        const body = files[p];
        if (body === undefined) continue;
        const bytes = Buffer.byteLength(body, "utf8");
        out.push(`___FILE___${p}___\n___BYTES___${bytes}___\n${body}___END___`);
      }
      return out.join("");
    };

    sshExec = async ({ remoteScript }) => {
      phaseScripts.push(remoteScript);
      if (remoteScript.includes("sha256sum")) {
        uploadCount += 1;
        return { code: 0, stdout: "", stderr: "" };
      }
      if (remoteScript.includes("___META___")) {
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 0, stdout: mockFetchStdout(remoteScript, remoteFiles), stderr: "" };
    };
  });

  test("exit preflight failure does not upload to entry", async () => {
    uploadCount = 0;
    const staleHost = {
      ...remoteFiles,
      "/etc/vpn-relay/fast.json": '{"stale-on-host":true}',
    };
    const failExec: SshExecFn = async ({ remoteScript, host }) => {
      if (host === "exit.test" && remoteScript.includes("command -v rathole")) {
        return { code: 1, stdout: "", stderr: "simulated exit preflight failure" };
      }
      if (remoteScript.includes("sha256sum")) {
        uploadCount += 1;
        return { code: 0, stdout: "", stderr: "" };
      }
      if (remoteScript.includes("___META___")) {
        return { code: 0, stdout: "", stderr: "" };
      }
      const out: string[] = [];
      for (const line of remoteScript.split("\n")) {
        const m = line.match(/if \[ -f '([^']+)' \]/);
        if (!m) continue;
        const p = m[1]!;
        const body = staleHost[p];
        if (body === undefined) continue;
        const bytes = Buffer.byteLength(body, "utf8");
        out.push(`___FILE___${p}___\n___BYTES___${bytes}___\n${body}___END___`);
      }
      return { code: 0, stdout: out.join(""), stderr: "" };
    };
    await expect(applyRelayPair({ db, masterKey, relayPairId: 1, sshExec: failExec })).rejects.toThrow(
      /exit preflight/,
    );
    expect(uploadCount).toBe(0);
  });

  test("noop when host files match render", async () => {
    uploadCount = 0;
    phaseScripts = [];
    const result = await applyRelayPair({ db, masterKey, relayPairId: 1, sshExec });
    expect(result.noop).toBe(true);
    expect(result.backupStamp).toBeNull();
    expect(uploadCount).toBe(0);
    expect(phaseScripts.some((s) => s.includes("systemctl restart"))).toBe(false);
  });
});