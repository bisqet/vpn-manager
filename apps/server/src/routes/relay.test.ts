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
});