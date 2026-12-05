import { describe, expect, test, beforeAll } from "bun:test";
import { Database } from "bun:sqlite";
import { SESSION_COOKIE } from "../auth/cookie";
import { encryptVpnPassword } from "../crypto/vpnSecret";
import { migrate } from "../db/migrate";
import { createApp } from "../index";
import { buildAdoptExistingPairFixture } from "../relay/adoptExistingPairFixture";
import { encryptRelaySecrets } from "../relay/relaySecretsCrypto";
import { withDefaultRelayConfig } from "../relay/defaults";
import type { SshExecFn } from "../vpn/sshExec";

const masterKey = crypto.getRandomValues(new Uint8Array(32));

describe("relay import live", () => {
  let db: Database;
  let sshExec: SshExecFn;

  beforeAll(async () => {
    db = new Database(":memory:");
    migrate(db);
    db.query(`INSERT INTO users (username, password_hash) VALUES ('admin', 'hash')`).run();
    db.query("INSERT INTO sessions (id, user_id, expires_at) VALUES (?, 1, ?)").run(
      "session-token",
      Date.now() + 3_600_000,
    );
    const sshEnc = await encryptVpnPassword(masterKey, "test-ssh-password");
    for (const label of ["entry", "exit"]) {
      db.query(
        `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce, operational_status)
         VALUES (?, ?, 22, 'root', ?, ?, 'working')`,
      ).run(label, `${label}.test`, sshEnc.ciphertext, sshEnc.nonce);
    }

    const { entryFiles, exitFiles, dockerProbeStdout, config, secrets } = buildAdoptExistingPairFixture();
    const enc = await encryptRelaySecrets(masterKey, secrets);
    db.query(
      `INSERT INTO relay_pairs (name, entry_profile_id, exit_profile_id, config_json, secrets_ciphertext, secrets_nonce, apply_status)
       VALUES ('pair', 1, 2, ?, ?, ?, 'draft')`,
    ).run(JSON.stringify(withDefaultRelayConfig(config)), enc.ciphertext, enc.nonce);

    sshExec = async ({ remoteScript, stdoutLimit }) => {
      if (remoteScript.includes("python3") && remoteScript.includes("docker ps")) {
        expect(stdoutLimit).toBe(0);
        return { stdout: `${dockerProbeStdout}\n`, stderr: "", code: 0 };
      }
      const all = { ...entryFiles, ...exitFiles };
      let stdout = "";
      for (const [p, content] of Object.entries(all)) {
        if (remoteScript.includes(`'${p}'`)) {
          const bytes = Buffer.byteLength(content, "utf8");
          stdout += `___FILE___${p}___\n___BYTES___${bytes}___\n${content}___END___`;
        }
      }
      return { stdout, stderr: "", code: 0 };
    };
  });

  test("POST import returns 200 and adoption payload", async () => {
    const app = createApp(db, { masterKey, staticDir: null }, { relay: { sshExec } });
    const res = await app.request("/api/relay-pairs/1/import", {
      method: "POST",
      headers: {
        Cookie: `${SESSION_COOKIE}=session-token`,
      },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      adoption?: { skipSidecarInstallScript?: boolean; hasSubsUsersSnapshot?: boolean };
      imported?: number;
    };
    expect(body.adoption?.skipSidecarInstallScript).toBe(true);
    expect(body.adoption?.hasSubsUsersSnapshot).toBe(true);
    const raw = JSON.stringify(body);
    expect(raw).not.toContain("subsUsersJsonSnapshot");
    expect(raw).not.toContain("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
    expect(raw).not.toContain("wgEntryPriv");
  });
});