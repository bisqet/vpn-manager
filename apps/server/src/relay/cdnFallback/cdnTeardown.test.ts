import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { migrate } from "../../db/migrate";
import { withDefaultRelayConfig } from "../defaults";
import { generateRelayPairSecrets } from "../keys";
import { encryptRelaySecrets } from "../relaySecretsCrypto";
import { buildChainTeardownScript } from "../relayTeardown";
import { relayPairConfigSchema } from "../types";
import {
  buildEmbeddedCdnTeardownPlan,
  renderManagedCdnTeardownShellForExit,
} from "./cdnTeardown";

describe("embedded CDN teardown", () => {
  test("skipNginxPaths omits managed conf from generic nginx cleanup", () => {
    const config = relayPairConfigSchema.parse(
      withDefaultRelayConfig({
        name: "p",
        entryAddresses: { ipv4: "203.0.113.1" },
        exitAddresses: { ipv4: "203.0.113.2" },
        cdnFallback: {
          enabled: true,
          deliveryDomain: "edge.example.test",
          nginxConfName: "vpn-manager-cdn-edge.conf",
        },
      }),
    );
    const conf = "/etc/nginx/conf.d/vpn-manager-cdn-edge.conf";
    const withoutSkip = buildChainTeardownScript(config, "exit", 22);
    expect(withoutSkip).toContain(conf);
    const withSkip = buildChainTeardownScript(config, "exit", 22, undefined, {
      exitAppendShell: "# managed rewrite",
      skipNginxPaths: [conf],
    });
    expect(withSkip).not.toMatch(new RegExp(`rm -f '${conf.replace(/\./g, "\\.")}'`));
    expect(withSkip).toContain("managed rewrite");
  });

  test("tearing down one sharer rewrites nginx for the remaining pair", async () => {
    const db = new Database(":memory:");
    migrate(db);
    const masterKey = new Uint8Array(32).fill(6);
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
    const sharedDomain = "shared.example.test";
    const mkPair = async (
      id: number,
      entryId: number,
      path: string,
      confName: string,
    ) => {
      const config = relayPairConfigSchema.parse(
        withDefaultRelayConfig({
          name: `p${id}`,
          entryAddresses: { ipv4: "203.0.113.10" },
          exitAddresses: { ipv4: "203.0.113.2" },
          cdnFallback: {
            enabled: true,
            deliveryDomain: sharedDomain,
            xhttpPath: path,
            nginxConfName: confName,
          },
        }),
      );
      const secrets = { ...(await generateRelayPairSecrets()), cdnEdgeTokenHex: "dd".repeat(32) };
      const enc = await encryptRelaySecrets(masterKey, secrets);
      db.query(
        `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json, secrets_ciphertext, secrets_nonce)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(id, `p${id}`, entryId, exitId, JSON.stringify(config), enc.ciphertext, enc.nonce);
      return config;
    };
    await mkPair(1, e1, "/assets/v2/a", "vpn-manager-cdn-shared.conf");
    const removedConfig = await mkPair(2, e2, "/assets/v2/b", "vpn-manager-cdn-shared.conf");

    const plan = buildEmbeddedCdnTeardownPlan(db, 2, removedConfig);
    expect(plan?.nginxConfName).toBe("vpn-manager-cdn-shared.conf");
    const shell = await renderManagedCdnTeardownShellForExit(
      db,
      masterKey,
      2,
      exitId,
      removedConfig,
    );
    expect(shell).toContain("/assets/v2/a");
    expect(shell).toContain("vpn-manager-cdn-shared.conf");
  });
});