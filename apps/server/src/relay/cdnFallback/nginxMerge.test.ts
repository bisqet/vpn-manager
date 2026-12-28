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
});