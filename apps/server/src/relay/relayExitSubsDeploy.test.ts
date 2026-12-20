import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { withDefaultRelayConfig } from "./defaults";
import { generateRelayPairSecrets } from "./keys";
import { buildExitSubsSftpFiles } from "./relayExitSubsDeploy";

describe("buildExitSubsSftpFiles", () => {
  test("writes per-token tree and subs-users.json", async () => {
    const db = new Database(":memory:");
    db.exec(`
      CREATE TABLE relay_subscribers (
        id INTEGER PRIMARY KEY,
        relay_pair_id INTEGER NOT NULL,
        display_name TEXT NOT NULL,
        token TEXT NOT NULL,
        disabled INTEGER NOT NULL DEFAULT 0,
        links_b64_lines TEXT,
        xray_json TEXT,
        singbox_json TEXT,
        clash_json TEXT,
        amneziawg_config TEXT,
        traffic_upload INTEGER NOT NULL DEFAULT 0,
        traffic_download INTEGER NOT NULL DEFAULT 0,
        traffic_total INTEGER NOT NULL DEFAULT 0,
        traffic_expire INTEGER NOT NULL DEFAULT 0
      );
    `);
    const token = "a".repeat(24);
    db.query(
      `INSERT INTO relay_subscribers (relay_pair_id, display_name, token) VALUES (1, 'alice', ?)`,
    ).run(token);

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
    db.exec(`
      CREATE TABLE relay_subscribers (
        id INTEGER PRIMARY KEY,
        relay_pair_id INTEGER NOT NULL,
        display_name TEXT NOT NULL,
        token TEXT NOT NULL,
        disabled INTEGER NOT NULL DEFAULT 0,
        links_b64_lines TEXT,
        xray_json TEXT,
        singbox_json TEXT,
        clash_json TEXT,
        amneziawg_config TEXT,
        traffic_upload INTEGER NOT NULL DEFAULT 0,
        traffic_download INTEGER NOT NULL DEFAULT 0,
        traffic_total INTEGER NOT NULL DEFAULT 0,
        traffic_expire INTEGER NOT NULL DEFAULT 0
      );
    `);
    const token = "b".repeat(24);
    const legacySingbox = JSON.stringify({
      dns: { servers: [{ tag: "local", address: "1.1.1.1" }], rules: [] },
      outbounds: [{ type: "urltest", tag: "auto", outbounds: ["hy2"], interval: "30s" }],
      route: { rules: [], final: "auto" },
    });
    db.query(
      `INSERT INTO relay_subscribers (relay_pair_id, display_name, token, singbox_json) VALUES (1, 'bob', ?, ?)`,
    ).run(token, legacySingbox);

    const config = withDefaultRelayConfig({
      name: "lab",
      entryAddresses: { ipv4: "203.0.113.10" },
      exitAddresses: { ipv4: "203.0.113.20", tlsName: "relay.test" },
    });
    const secrets = await generateRelayPairSecrets();
    const files = await buildExitSubsSftpFiles({ db, relayPairId: 1, config, secrets });

    const rebuilt = JSON.parse(files[`/root/vpn-subs/users/${token}/singbox.json`]!) as {
      outbounds: Record<string, unknown>[];
    };
    const auto = rebuilt.outbounds.find((o) => o.tag === "auto");
    expect(auto?.interval).toBe("3m");
    expect(auto?.tolerance).toBe(150);
    expect(auto?.interrupt_exist_connections).toBe(false);
  });
});