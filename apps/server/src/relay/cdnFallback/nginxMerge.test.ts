import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { migrate } from "../../db/migrate";
import { withDefaultRelayConfig } from "../defaults";
import { generateRelayPairSecrets } from "../keys";
import { encryptRelaySecrets } from "../relaySecretsCrypto";
import { relayPairConfigSchema } from "../types";
import {
  buildCdnNginxDeletionShell,
  CDN_NGINX_MANAGED_HEADER,
  mergeCdnNginxIntoExitDesired,
} from "./nginxMerge";

describe("cdn nginx merge", () => {
  test("removes stale managed conf not referenced by any pair", async () => {
    const db = new Database(":memory:");
    migrate(db);
    const masterKey = new Uint8Array(32).fill(4);
    const exitId = Number(
      db
        .query(
          `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
           VALUES ('exit', '203.0.113.2', 22, 'root', ?, ?)`,
        )
        .run(new Uint8Array(1), new Uint8Array(1)).lastInsertRowid,
    );
    const entryId = Number(
      db
        .query(
          `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
           VALUES ('entry', '203.0.113.1', 22, 'root', ?, ?)`,
        )
        .run(new Uint8Array(1), new Uint8Array(1)).lastInsertRowid,
    );
    const config = relayPairConfigSchema.parse(
      withDefaultRelayConfig({
        name: "p1",
        entryAddresses: { ipv4: "203.0.113.1" },
        exitAddresses: { ipv4: "203.0.113.2" },
        cdnFallback: {
          enabled: true,
          deliveryDomain: "edge.example.test",
          xhttpPath: "/assets/v2/aa",
          nginxConfName: "vpn-manager-cdn-origin.conf",
        },
      }),
    );
    const secrets = { ...(await generateRelayPairSecrets()), cdnEdgeTokenHex: "a".repeat(64) };
    const enc = await encryptRelaySecrets(masterKey, secrets);
    db.query(
      `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json, secrets_ciphertext, secrets_nonce)
       VALUES (1, 'p1', ?, ?, ?, ?, ?)`,
    ).run(entryId, exitId, JSON.stringify(config), enc.ciphertext, enc.nonce);

    const stalePath = "/etc/nginx/conf.d/vpn-manager-cdn-orphan.conf";
    const exitDesired: Record<string, string> = {};
    const exitActual: Record<string, string> = {
      [stalePath]: `${CDN_NGINX_MANAGED_HEADER}orphan)\nserver {}\n`,
    };

    const result = await mergeCdnNginxIntoExitDesired(
      db,
      masterKey,
      exitId,
      1,
      config,
      secrets,
      exitDesired,
      exitActual,
    );

    expect(result.removedPaths).toContain(stalePath);
    expect(exitDesired[stalePath]).toBeUndefined();
    const delScript = buildCdnNginxDeletionShell([stalePath]);
    expect(delScript).toContain("rm -f");
    expect(delScript).toContain(CDN_NGINX_MANAGED_HEADER);
  });

  test("does not delete skipNginxOrigin pair nginx conf when another pair applies", async () => {
    const db = new Database(":memory:");
    migrate(db);
    const masterKey = new Uint8Array(32).fill(5);
    const exitId = Number(
      db
        .query(
          `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
           VALUES ('exit', '203.0.113.2', 22, 'root', ?, ?)`,
        )
        .run(new Uint8Array(1), new Uint8Array(1)).lastInsertRowid,
    );
    const e1 = Number(
      db
        .query(
          `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
           VALUES ('e1', '203.0.113.10', 22, 'root', ?, ?)`,
        )
        .run(new Uint8Array(1), new Uint8Array(1)).lastInsertRowid,
    );
    const e2 = Number(
      db
        .query(
          `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
           VALUES ('e2', '203.0.113.11', 22, 'root', ?, ?)`,
        )
        .run(new Uint8Array(1), new Uint8Array(1)).lastInsertRowid,
    );
    const skipConf = "vpn-manager-cdn-manual.conf";
    const skipPath = `/etc/nginx/conf.d/${skipConf}`;
    const skipCfg = relayPairConfigSchema.parse(
      withDefaultRelayConfig({
        name: "skip",
        entryAddresses: { ipv4: "203.0.113.10" },
        exitAddresses: { ipv4: "203.0.113.2" },
        cdnFallback: {
          enabled: true,
          deliveryDomain: "manual.example.test",
          xhttpPath: "/assets/v2/m",
          nginxConfName: skipConf,
          skipNginxOrigin: true,
        },
      }),
    );
    const skipSecrets = { ...(await generateRelayPairSecrets()), cdnEdgeTokenHex: "aa".repeat(32) };
    db.query(
      `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json, secrets_ciphertext, secrets_nonce)
       VALUES (1, 'skip', ?, ?, ?, ?, ?)`,
    ).run(e1, exitId, JSON.stringify(skipCfg), new Uint8Array(1), new Uint8Array(2));

    const activeCfg = relayPairConfigSchema.parse(
      withDefaultRelayConfig({
        name: "managed",
        entryAddresses: { ipv4: "203.0.113.11" },
        exitAddresses: { ipv4: "203.0.113.2" },
        cdnFallback: {
          enabled: true,
          deliveryDomain: "managed.example.test",
          xhttpPath: "/assets/v2/a",
          nginxConfName: "vpn-manager-cdn-managed.conf",
        },
      }),
    );
    const activeSecrets = { ...(await generateRelayPairSecrets()), cdnEdgeTokenHex: "bb".repeat(32) };
    const enc = await encryptRelaySecrets(masterKey, activeSecrets);
    db.query(
      `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json, secrets_ciphertext, secrets_nonce)
       VALUES (2, 'managed', ?, ?, ?, ?, ?)`,
    ).run(e2, exitId, JSON.stringify(activeCfg), enc.ciphertext, enc.nonce);

    const exitActual: Record<string, string> = {
      [skipPath]: `${CDN_NGINX_MANAGED_HEADER}manual)\nserver {}\n`,
    };
    const exitDesired: Record<string, string> = {};
    const result = await mergeCdnNginxIntoExitDesired(
      db,
      masterKey,
      exitId,
      2,
      activeCfg,
      activeSecrets,
      exitDesired,
      exitActual,
    );
    expect(result.removedPaths).not.toContain(skipPath);
    expect(exitActual[skipPath]).toBeDefined();
  });
});