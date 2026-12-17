import { describe, expect, test, beforeAll } from "bun:test";
import { Database } from "bun:sqlite";
import { SESSION_COOKIE } from "../auth/cookie";
import { migrate } from "../db/migrate";
import { createApp } from "../index";

const masterKey = crypto.getRandomValues(new Uint8Array(32));

function seedDb(db: Database) {
  migrate(db);
  db.query(`INSERT INTO users (username, password_hash) VALUES ('admin', 'hash')`).run();
  db.query("INSERT INTO sessions (id, user_id, expires_at) VALUES (?, 1, ?)").run(
    "session-token",
    Date.now() + 3_600_000,
  );
  db.query(
    `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce, operational_status)
     VALUES ('entry', 'entry.test', 22, 'root', x'00', x'00', 'working')`,
  ).run();
  db.query(
    `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce, operational_status)
     VALUES ('exit', 'exit.test', 22, 'root', x'00', x'00', 'working')`,
  ).run();
}

describe("relay API", () => {
  let db: Database;
  beforeAll(() => {
    db = new Database(":memory:");
    seedDb(db);
  });

  test("creates relay pair and serves subscription by UA", async () => {
    const app = createApp(db, { masterKey, staticDir: null });
    const createRes = await app.request("/api/relay-pairs", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: `${SESSION_COOKIE}=session-token`,
      },
      body: JSON.stringify({
        name: "Lab pair",
        entryProfileId: 1,
        exitProfileId: 2,
        config: {
          entryAddresses: { ipv4: "203.0.113.1", ipv6: "2001:db8::1" },
          exitAddresses: { ipv4: "203.0.113.2", ipv6: "2001:db8::2" },
        },
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { relayPair: { id: number } };
    const subRes = await app.request(`/api/relay-pairs/${created.relayPair.id}/subscribers`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: `${SESSION_COOKIE}=session-token`,
      },
      body: JSON.stringify({
        displayName: "De-frankfurt-TEST",
        linksB64Lines: "dmxlc3M6Ly9leGFtcGxl",
      }),
    });
    expect(subRes.status).toBe(201);
    const sub = (await subRes.json()) as { id: number };
    const bundleRes = await app.request(
      `/api/relay-pairs/${created.relayPair.id}/subscribers/${sub.id}/bundle`,
      {
        headers: {
          Cookie: `${SESSION_COOKIE}=session-token`,
          "User-Agent": "v2rayN/6.42",
        },
      },
    );
    expect(bundleRes.status).toBe(200);
    expect(bundleRes.headers.get("X-Sub-Format")).toBe("json");
  });

  test("exit-panel-credentials stores panel secrets after login", async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("/login")) {
        return new Response(JSON.stringify({ success: true, msg: "ok" }), {
          status: 200,
          headers: { "set-cookie": "3x-ui=e2e-session; Path=/" },
        });
      }
      return origFetch(input, init);
    };
    try {
      const app = createApp(db, { masterKey, staticDir: null });
      const existing = db.query<{ id: number }, []>("SELECT id FROM relay_pairs LIMIT 1").get();
      if (!existing) throw new Error("expected relay pair from prior test");
      const credRes = await app.request(`/api/relay-pairs/${existing.id}/exit-panel-credentials`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: `${SESSION_COOKIE}=session-token`,
        },
        body: JSON.stringify({
          panelHostname: "203.0.113.50",
          panelWebBasePath: "/",
          panelAdminUsername: "admin",
          panelAdminPassword: "secret",
          panelHttpsPort: 2053,
        }),
      });
      expect(credRes.status).toBe(200);
      const row = db
        .query<{ panel_hostname: string | null; xui_secrets_ciphertext: Uint8Array | null }>(
          "SELECT panel_hostname, xui_secrets_ciphertext FROM vpn_profiles WHERE id = 2",
        )
        .get()!;
      expect(row.panel_hostname).toBe("203.0.113.50");
      expect(row.xui_secrets_ciphertext?.byteLength).toBeGreaterThan(0);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});