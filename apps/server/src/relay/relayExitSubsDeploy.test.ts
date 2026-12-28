import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { withDefaultRelayConfig } from "./defaults";
import { generateRelayPairSecrets } from "./keys";
import { buildExitSubsSftpFiles } from "./relayExitSubsDeploy";
import {
  DEFAULT_TEST_MASTER_KEY,
  prepareProtectedDb,
  seedRelaySubscriber,
} from "../testHelpers/protectedSeed";

function seedMinimalRelayPair(db: Database): void {
  db.query(
    `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce, operational_status)
     VALUES ('entry', '203.0.113.10', 22, 'root', x'00', x'00', 'working'),
            ('exit', '203.0.113.20', 22, 'root', x'00', x'00', 'working')`,
  ).run();
  db.query(
    `INSERT INTO relay_pairs (entry_profile_id, exit_profile_id, name, config_json, apply_status)
     VALUES (1, 2, 'pair', '{}', 'applied')`,
  ).run();
}

describe("buildExitSubsSftpFiles", () => {
  test("writes per-token tree and subs-users.json", async () => {
    const db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    prepareProtectedDb(db, DEFAULT_TEST_MASTER_KEY);
    seedMinimalRelayPair(db);
    const token = "a".repeat(24);
    seedRelaySubscriber(db, { relayPairId: 1, displayName: "alice", token });

    const config = withDefaultRelayConfig({
      name: "lab",
      entryAddresses: { ipv4: "203.0.113.10" },
      exitAddresses: { ipv4: "203.0.113.20", tlsName: "relay.test" },
    });
    const secrets = await generateRelayPairSecrets();
    const files = await buildExitSubsSftpFiles({ db, relayPairId: 1, config, secrets });

    expect(files["/root/vpn-subs/subs-users.json"]).toContain(token);
    expect(files[`/root/vpn-subs/users/${token}/xray.json`]).toContain("balancerTag");
    expect(files[`/root/vpn-subs/users/${token}/links.txt`]).toContain("hysteria2://");
  });

  test("rebuilds stored singbox_json when urltest still has legacy 30s interval", async () => {
    const db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    prepareProtectedDb(db, DEFAULT_TEST_MASTER_KEY);
    seedMinimalRelayPair(db);
    const token = "b".repeat(24);
    const legacySingbox = JSON.stringify({
      dns: { servers: [{ tag: "local", address: "1.1.1.1" }], rules: [] },
      outbounds: [{ type: "urltest", tag: "auto", outbounds: ["hy2"], interval: "30s" }],
      route: { rules: [], final: "auto" },
    });
    seedRelaySubscriber(db, {
      relayPairId: 1,
      displayName: "bob",
      token,
      singboxJson: legacySingbox,
    });

    const config = withDefaultRelayConfig({
      name: "lab",
      entryAddresses: { ipv4: "203.0.113.10" },
      exitAddresses: { ipv4: "203.0.113.20", tlsName: "relay.test" },
    });
    const secrets = await generateRelayPairSecrets();
    const files = await buildExitSubsSftpFiles({ db, relayPairId: 1, config, secrets });
    const sing = files[`/root/vpn-subs/users/${token}/singbox.json`]!;
    expect(sing).toContain('"interval": "3m"');
  });
});