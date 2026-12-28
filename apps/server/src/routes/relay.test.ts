import { describe, expect, test, beforeAll } from "bun:test";
import { Database } from "bun:sqlite";
import { SESSION_COOKIE } from "../auth/cookie";
import { migrate } from "../db/migrate";
import { createApp } from "../index";
import { decryptRelaySecrets, encryptRelaySecrets } from "../relay/relaySecretsCrypto";
import { XRAY_BACKBONE_EXIT_SYSTEMD_UNIT } from "../relay/xrayTieredBackbone/constants";
import { seedTestSession } from "../testHelpers/session";

const masterKey = crypto.getRandomValues(new Uint8Array(32));

function seedDb(db: Database) {
  migrate(db);
  db.query(`INSERT INTO users (username, password_hash) VALUES ('admin', 'hash')`).run();
  seedTestSession(db, { token: "session-token", userId: 1, expiresAt: Date.now() + 3_600_000 });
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

  test("apply-plan backfills backbone reality material before rendering paths", async () => {
    const app = createApp(db, { masterKey, staticDir: null });
    const row = db.query<{ id: number; secrets_ciphertext: Uint8Array; secrets_nonce: Uint8Array }>(
      "SELECT id, secrets_ciphertext, secrets_nonce FROM relay_pairs LIMIT 1",
    ).get();
    if (!row) throw new Error("expected relay pair from prior test");
    const secrets = await decryptRelaySecrets(masterKey, row.secrets_ciphertext, row.secrets_nonce);
    const withoutBackbone = {
      ...secrets,
      panelRealityByTag: { ...(secrets.panelRealityByTag ?? {}) },
    };
    delete withoutBackbone.panelRealityByTag!["relay-backbone-reality"];
    const enc = await encryptRelaySecrets(masterKey, withoutBackbone);
    db.query("UPDATE relay_pairs SET secrets_ciphertext = ?, secrets_nonce = ? WHERE id = ?").run(
      enc.ciphertext,
      enc.nonce,
      row.id,
    );

    const res = await app.request(`/api/relay-pairs/${row.id}/apply-plan`, {
      method: "POST",
      headers: { Cookie: `${SESSION_COOKIE}=session-token` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { entryPhases: unknown[]; exitPhases: unknown[] };
    expect(body.entryPhases.length).toBeGreaterThan(0);
    expect(body.exitPhases.length).toBeGreaterThan(0);
    const exitSystemd = (
      body.exitPhases as Array<{ id: string; script: string }>
    ).find((p) => p.id === "systemd");
    expect(exitSystemd?.script).toContain(XRAY_BACKBONE_EXIT_SYSTEMD_UNIT);
    expect(exitSystemd?.script).not.toContain("systemctl restart 'vpn-fast.service'");
    expect(exitSystemd?.script).toContain("systemctl stop 'vpn-fast.service'");
  });

  test("PATCH cdn-fallback with null disables CDN", async () => {
    const app = createApp(db, { masterKey, staticDir: null });
    const row = db.query<{ id: number }, []>("SELECT id FROM relay_pairs LIMIT 1").get();
    if (!row) throw new Error("expected relay pair from prior test");
    const enableRes = await app.request(`/api/relay-pairs/${row.id}/cdn-fallback`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Cookie: `${SESSION_COOKIE}=session-token`,
      },
      body: JSON.stringify({
        cdnFallback: {
          enabled: true,
          deliveryDomain: "cdn-disable-test.example",
          xhttpPath: "/assets/v2/abcd1234",
          provider: "yandex-cdn",
        },
      }),
    });
    expect(enableRes.status).toBe(200);
    const afterEnable = db
      .query<{ config_json: string }, [number]>("SELECT config_json FROM relay_pairs WHERE id = ?")
      .get(row.id)!;
    expect(
      (JSON.parse(afterEnable.config_json) as { cdnFallback?: { enabled: boolean } }).cdnFallback
        ?.enabled,
    ).toBe(true);

    const patchRes = await app.request(`/api/relay-pairs/${row.id}/cdn-fallback`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Cookie: `${SESSION_COOKIE}=session-token`,
      },
      body: JSON.stringify({ cdnFallback: null }),
    });
    expect(patchRes.status).toBe(200);
    const stored = db
      .query<{ config_json: string }, [number]>("SELECT config_json FROM relay_pairs WHERE id = ?")
      .get(row.id)!;
    const storedConfig = JSON.parse(stored.config_json) as {
      cdnFallback?: { enabled: boolean };
    };
    expect(storedConfig.cdnFallback?.enabled).toBe(false);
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