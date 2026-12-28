import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { migrate } from "../db/migrate";
import { encryptVpnPassword } from "../crypto/vpnSecret";
import { buildAdoptExistingPairFixture } from "./adoptExistingPairFixture";
import { renderEntryRelayFiles, renderExitRelayFiles } from "./renderRelayBundle";
import { encryptRelaySecrets } from "./relaySecretsCrypto";
import { withDefaultRelayConfig } from "./defaults";
import { applyRelayPair } from "./relayApply";
import { mockRemoteFetchStdout } from "./relayRemoteMock";
import type { SshExecFn } from "../vpn/sshExec";
import { CDN_NGINX_MANAGED_HEADER } from "./cdnFallback/nginxMerge";
import { relayPairConfigSchema } from "./types";
import { ensureCdnFallbackSecrets } from "./cdnFallback/secrets";
import { generateRelayPairSecrets } from "./keys";

const masterKey = crypto.getRandomValues(new Uint8Array(32));

describe("applyRelayPair CDN rollback", () => {
  afterEach(() => {
    delete process.env.RELAY_E2E_INJECT_FAIL_PHASE;
  });

  test("failed apply phase rolls back backed-up CDN nginx paths", async () => {
    process.env.RELAY_E2E_INJECT_FAIL_PHASE = "deploy_configs";
    const base = buildAdoptExistingPairFixture();
    const config = relayPairConfigSchema.parse(
      withDefaultRelayConfig({
        ...base.config,
        cdnFallback: {
          enabled: true,
          deliveryDomain: "edge.example.test",
          xhttpPath: "/assets/v2/aa",
          nginxConfName: "vpn-manager-cdn-origin.conf",
          vlessencEnabled: false,
        },
      }),
    );
    const secrets = ensureCdnFallbackSecrets({
      ...base.secrets,
      ...(await generateRelayPairSecrets()),
      cdnEdgeTokenHex: "ff".repeat(32),
    }).secrets;

    const db = new Database(":memory:");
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
    ).run(JSON.stringify(config), enc.ciphertext, enc.nonce);

    const entryFiles = renderEntryRelayFiles(config, secrets).files;
    const renderedExit = renderExitRelayFiles(config, secrets).files;
    const cdnPath = "/etc/nginx/conf.d/vpn-manager-cdn-origin.conf";
    const exitFiles: Record<string, string> = {
      ...renderedExit,
      "/etc/vpn-relay/backbone.active": "v6\n",
      "/etc/vpn-relay/rathole-client.toml": renderedExit["/etc/vpn-relay/rathole-client.v6.toml"]!,
      [cdnPath]: `${CDN_NGINX_MANAGED_HEADER}edge)\nserver {}\n`,
    };

    const phaseScripts: string[] = [];
    const sshExec: SshExecFn = async ({ host, remoteScript }) => {
      phaseScripts.push(remoteScript);
      if (remoteScript.includes("___LIST_DONE___") && remoteScript.includes("vpn-manager-cdn")) {
        return { code: 0, stdout: "___LIST_DONE___", stderr: "" };
      }
      if (remoteScript.includes("owner.json")) {
        return { code: 0, stdout: "{}", stderr: "" };
      }
      if (remoteScript.includes("sha256sum") || remoteScript.includes("___META___")) {
        return { code: 0, stdout: "", stderr: "" };
      }
      const files = host === "entry.test" ? entryFiles : exitFiles;
      const fetched = mockRemoteFetchStdout(remoteScript, files);
      if (fetched.includes("___FETCH_DONE___") || remoteScript.includes("if [ -f ")) {
        return { code: 0, stdout: fetched, stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    };

    await expect(
      applyRelayPair({ db, masterKey, relayPairId: 1, sshExec, force: true }),
    ).rejects.toThrow();

    const rollbackScripts = phaseScripts.filter(
      (s) => s.includes('manifest="$base/MANIFEST"') && s.includes('cp -a "$src" "$f"'),
    );
    expect(rollbackScripts.length).toBeGreaterThan(0);
    const exitRollback = rollbackScripts[rollbackScripts.length - 1]!;
    expect(exitRollback).toContain(`'${cdnPath}'`);
    expect(exitRollback).toContain('/etc/nginx/conf.d/vpn-manager-cdn*.conf');
    expect(exitRollback).toMatch(/systemctl reload nginx/);
    expect(exitRollback).not.toContain("reload_nginx=0");
  });
});