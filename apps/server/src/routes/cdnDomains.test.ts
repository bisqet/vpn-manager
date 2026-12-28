import { beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { SESSION_COOKIE } from "../auth/cookie";
import { migrate } from "../db/migrate";
import { createApp } from "../index";
import { withDefaultRelayConfig } from "../relay/defaults";
import { relayPairConfigSchema } from "../relay/types";

const masterKey = new Uint8Array(32).fill(5);

describe("cdnDomains routes", () => {
  let db: Database;

  beforeEach(() => {
    db = new Database(":memory:");
    migrate(db);
    db.query("INSERT INTO users (username, password_hash) VALUES (?, ?)").run("u", "h");
    db.query("INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, ?)").run("s", 1, Date.now() + 60_000);
    db.query(
      `INSERT INTO vpn_profiles (id, label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
       VALUES (1, 'entry', '198.51.100.1', 22, 'root', ?, ?),
              (2, 'exit', '203.0.113.2', 22, 'root', ?, ?),
              (3, 'entry-b', '198.51.100.3', 22, 'root', ?, ?)`,
    ).run(
      new Uint8Array(1),
      new Uint8Array(1),
      new Uint8Array(1),
      new Uint8Array(1),
      new Uint8Array(1),
      new Uint8Array(1),
    );
  });

  test("GET /api/cdn-domains returns shareable domain on exit", async () => {
    const cfg = relayPairConfigSchema.parse(
      withDefaultRelayConfig({
        name: "c",
        entryAddresses: { ipv4: "198.51.100.1" },
        exitAddresses: { ipv4: "203.0.113.2" },
        cdnFallback: {
          enabled: true,
          provider: "yandex-cdn",
          deliveryDomain: "edge.example.test",
          xhttpPath: "/assets/v2/abc",
        },
      }),
    );
    db.query(
      `INSERT INTO relay_pairs (name, entry_profile_id, exit_profile_id, config_json, secrets_ciphertext, secrets_nonce)
       VALUES ('c', 1, 2, ?, ?, ?),
              ('other', 3, 2, ?, ?, ?)`,
    ).run(
      JSON.stringify(cfg),
      new Uint8Array(1),
      new Uint8Array(2),
      JSON.stringify(
        relayPairConfigSchema.parse({
          ...cfg,
          cdnFallback: { ...cfg.cdnFallback!, xhttpPath: "/assets/v2/def" },
        }),
      ),
      new Uint8Array(3),
      new Uint8Array(4),
    );

    const app = createApp(db, { masterKey, databasePath: ":memory:" });
    const res = await app.request("/api/cdn-domains?exitProfileId=2&entryProfileId=1", {
      headers: { Cookie: `${SESSION_COOKIE}=s` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      domainsOnExit: Array<{ domain: string; shareable: boolean; suggestedPath: string }>;
    };
    expect(
      body.domainsOnExit.some((d) => d.domain === "edge.example.test" && d.shareable && d.usedPaths.length >= 2),
    ).toBe(true);
    expect(body.domainsOnExit[0]?.suggestedPath).toMatch(/^\/assets\/v2\/[a-f0-9]+$/);
  });
});