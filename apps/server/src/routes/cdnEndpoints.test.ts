import { beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { SESSION_COOKIE } from "../auth/cookie";
import { migrate } from "../db/migrate";
import { createApp } from "../index";
import {
  planCdnEndpointNginxApply,
  renderCdnEndpointNginxApplyScript,
} from "../cdnEndpoints/nginxApply";
import { cdnFallbackEndpointSchema } from "../relay/cdnFallback/schema";
import { generateRelayPairSecrets } from "../relay/keys";
import { ensureCdnFallbackSecrets } from "../relay/cdnFallback/secrets";
import { portPurposeForEndpoint } from "../cdnEndpoints/schema";
import { seedTestSession } from "../testHelpers/session";

const masterKey = new Uint8Array(32).fill(7);

function seedAuth(db: Database) {
  db.query("INSERT INTO users (username, password_hash) VALUES (?, ?)").run("admin", "hash");
  seedTestSession(db, { token: "session-token", userId: 1, expiresAt: Date.now() + 60_000 });
}

function seedProfile(db: Database): number {
  db.query(
    `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
     VALUES (?, ?, 22, 'root', ?, ?)`,
  ).run("exit-1", "198.51.100.1", new Uint8Array(1), new Uint8Array(1));
  return 1;
}

describe("cdnEndpoints routes & db", () => {
  let db: Database;

  beforeEach(() => {
    db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    migrate(db);
    seedAuth(db);
    seedProfile(db);
  });

  test("CRUD allocates loopback port and releases on delete", async () => {
    const app = createApp(db, { masterKey, databasePath: ":memory:" });
    const headers = {
      Cookie: `${SESSION_COOKIE}=session-token`,
      "Content-Type": "application/json",
    };

    const createRes = await app.request("/api/cdn-endpoints", {
      method: "POST",
      headers,
      body: JSON.stringify({
        label: "Yandex edge",
        provider: "yandex-cdn",
        originProfileId: 1,
        deliveryDomain: "cdn.example.test",
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { endpoint: { id: number; listenPort: number } };
    expect(created.endpoint.listenPort).toBeGreaterThanOrEqual(28_000);
    const alloc = db
      .query<{ port: number }, [string]>(
        `SELECT port FROM host_port_allocations WHERE purpose = ?`,
      )
      .get(portPurposeForEndpoint(created.endpoint.id));
    expect(alloc?.port).toBe(created.endpoint.listenPort);

    const listRes = await app.request("/api/cdn-endpoints", { headers: { Cookie: headers.Cookie } });
    expect(listRes.status).toBe(200);
    const list = (await listRes.json()) as { endpoints: { edgeTokenMasked: string }[] };
    expect(list.endpoints).toHaveLength(1);
    expect(list.endpoints[0]?.edgeTokenMasked).not.toMatch(/^[0-9a-f]{32}$/i);

    const delRes = await app.request(`/api/cdn-endpoints/${created.endpoint.id}`, {
      method: "DELETE",
      headers: { Cookie: headers.Cookie },
    });
    expect(delRes.status).toBe(200);
    const afterAlloc = db
      .query<{ c: number }, [string]>(`SELECT COUNT(*) AS c FROM host_port_allocations WHERE purpose = ?`)
      .get(portPurposeForEndpoint(created.endpoint.id));
    expect(afterAlloc?.c).toBe(0);
  });

  test("DELETE returns 409 when relay pair references endpoint", async () => {
    const app = createApp(db, { masterKey, databasePath: ":memory:" });
    const headers = { Cookie: `${SESSION_COOKIE}=session-token`, "Content-Type": "application/json" };
    const createRes = await app.request("/api/cdn-endpoints", {
      method: "POST",
      headers,
      body: JSON.stringify({
        label: "edge",
        provider: "custom",
        originProfileId: 1,
        deliveryDomain: "cdn2.example.test",
      }),
    });
    const { endpoint } = (await createRes.json()) as { endpoint: { id: number } };
    db.query(
      `INSERT INTO relay_pairs (name, entry_profile_id, exit_profile_id, config_json, secrets_ciphertext, secrets_nonce)
       VALUES ('p', 1, 1, ?, ?, ?)`,
    ).run(
      JSON.stringify({ name: "p", entryAddresses: { ipv4: "1.2.3.4" }, exitAddresses: { ipv4: "5.6.7.8" }, cdnEndpointId: endpoint.id }),
      new Uint8Array(1),
      new Uint8Array(1),
    );
    const delRes = await app.request(`/api/cdn-endpoints/${endpoint.id}`, {
      method: "DELETE",
      headers: { Cookie: headers.Cookie },
    });
    expect(delRes.status).toBe(409);
  });

  test("transactional nginx script rolls back on nginx -t failure", async () => {
    const cf = cdnFallbackEndpointSchema.parse({
      enabled: true,
      deliveryDomain: "cdn.example.test",
      xhttpPath: "/assets/v2/feed-e1",
      xrayCdnListenPort: 28001,
      serviceName: "xray-cdn-e1",
      nginxConfName: "vpn-manager-cdn-e1.conf",
    });
    const secrets = (await ensureCdnFallbackSecrets(await generateRelayPairSecrets())).secrets;
    const plan = planCdnEndpointNginxApply(1, "vpn-manager-cdn-e1.conf", cf, secrets);
    const script = renderCdnEndpointNginxApplyScript(plan);
    expect(script).toContain("vpnmgr_nginx_test");
    expect(script).toContain("vpnmgr_rollback");
    expect(script).toContain("flock");
    expect(script).toContain("/etc/nginx/snippets/vpn-manager-cdn-e1.conf");
  });

  test("POST /test returns four steps", async () => {
    const app = createApp(db, { masterKey, databasePath: ":memory:" });
    const headers = { Cookie: `${SESSION_COOKIE}=session-token`, "Content-Type": "application/json" };
    const createRes = await app.request("/api/cdn-endpoints", {
      method: "POST",
      headers,
      body: JSON.stringify({
        label: "edge",
        provider: "vk-cdn",
        originProfileId: 1,
        deliveryDomain: "localhost",
      }),
    });
    const { endpoint } = (await createRes.json()) as { endpoint: { id: number } };
    const testRes = await app.request(`/api/cdn-endpoints/${endpoint.id}/test`, {
      method: "POST",
      headers: { Cookie: headers.Cookie },
    });
    expect(testRes.status).toBe(200);
    const body = (await testRes.json()) as { steps: { id: string }[] };
    expect(body.steps.map((s) => s.id)).toEqual(["dns", "tls", "http", "origin"]);
  });
});