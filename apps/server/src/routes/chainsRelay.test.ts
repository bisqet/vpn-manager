import { beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { SESSION_COOKIE } from "../auth/cookie";
import { migrate } from "../db/migrate";
import type { Env } from "../env";
import { createApp } from "../index";
import { decryptRelaySecrets } from "../relay/relaySecretsCrypto";

const env: Env = {
  port: 3000,
  databasePath: ":memory:",
  masterKey: new Uint8Array(32).fill(7),
};

describe("chains <-> relay unified API", () => {
  let db: Database;

  beforeEach(() => {
    db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    migrate(db);
    db.query("INSERT INTO users (username, password_hash) VALUES (?, ?)").run("alice", "hash");
    db.query("INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, ?)").run(
      "session-token",
      1,
      Date.now() + 60_000,
    );
  });

  function seedProfile(label: string, host: string) {
    const res = db
      .query(
        `INSERT INTO vpn_profiles (
          label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce
        ) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(label, host, 22, "root", new Uint8Array([1]), new Uint8Array([2]));
    return Number(res.lastInsertRowid);
  }

  test("POST /api/chains/:id/relay auto-creates backing relay pair with smart defaults and Reality keys", async () => {
    const app = createApp(db, env);
    const entryId = seedProfile("moscow-entry", "198.51.100.10");
    const exitId = seedProfile("de-exit", "203.0.113.20");

    const createChainRes = await app.request("/api/chains", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: `${SESSION_COOKIE}=session-token`,
      },
      body: JSON.stringify({
        name: "Moscow to DE",
        vpnProfileIds: [entryId, exitId],
      }),
    });
    expect(createChainRes.status).toBe(201);
    const createdChain = (await createChainRes.json()) as { id: number; relay?: unknown };
    expect(createdChain.relay).toBeUndefined();

    const ensureRes = await app.request(`/api/chains/${createdChain.id}/relay`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: `${SESSION_COOKIE}=session-token`,
      },
      body: JSON.stringify({}),
    });
    expect(ensureRes.status).toBe(201);
    const ensureBody = (await ensureRes.json()) as {
      created: boolean;
      relayPairId: number;
      chain: { id: number; relay?: { relayPairId: number; applyStatus: string; protocols: string[]; cdnFallbackEnabled: boolean } };
    };
    expect(ensureBody.created).toBe(true);
    expect(ensureBody.chain.relay?.relayPairId).toBe(ensureBody.relayPairId);
    expect(ensureBody.chain.relay?.applyStatus).toBe("draft");
    expect(ensureBody.chain.relay?.protocols).toEqual([
      "Hysteria2",
      "Hysteria2 Backup",
      "TUIC",
      "VLESS Vision",
      "VLESS TCP REALITY",
      "VLESS XHTTP H3",
      "VLESS XHTTP Selfsteal",
      "VLESS XHTTP REALITY",
      "VLESS XHTTP",
    ]);
    expect(ensureBody.chain.relay?.cdnFallbackEnabled).toBe(false);

    // Check generated relay_pairs config and Reality keys
    const row = db
      .query<{ config_json: string; secrets_ciphertext: Uint8Array; secrets_nonce: Uint8Array }, [number]>(
        "SELECT config_json, secrets_ciphertext, secrets_nonce FROM relay_pairs WHERE id = ?",
      )
      .get(ensureBody.relayPairId)!;
    const cfg = JSON.parse(row.config_json) as {
      profileNamePrefix: string;
      entryUserspaceWireguard: boolean;
      entryAddresses: { ipv4: string; tlsName?: string };
      exitAddresses: { ipv4: string; wanInterface?: string; tlsName?: string };
    };
    expect(cfg.profileNamePrefix).toBe("de-exit");
    expect(cfg.entryUserspaceWireguard).toBe(true);
    expect(cfg.entryAddresses).toEqual({ ipv4: "198.51.100.10", tlsName: "198-51-100-10.sslip.io" });
    expect(cfg.exitAddresses).toEqual({
      ipv4: "203.0.113.20",
      wanInterface: "ens3",
      tlsName: "203-0-113-20.sslip.io",
    });

    const secrets = await decryptRelaySecrets(env.masterKey, row.secrets_ciphertext, row.secrets_nonce);
    expect(secrets.panelRealityByTag?.["relay-vision"]?.publicKeyB64).toBeTruthy();
    expect(secrets.panelRealityByTag?.["relay-vision"]?.shortIds[0]).toBeTruthy();

    // Idempotent second call with cdnFallback enabled
    const updateRes = await app.request(`/api/chains/${createdChain.id}/relay`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: `${SESSION_COOKIE}=session-token`,
      },
      body: JSON.stringify({
        cdnFallback: {
          enabled: true,
          provider: "vk-cdn",
          deliveryDomain: "cdn.example.test",
          xhttpPath: "/assets/v2/feed",
        },
      }),
    });
    expect(updateRes.status).toBe(200);
    const updateBody = (await updateRes.json()) as {
      created: boolean;
      chain: { relay?: { cdnFallbackEnabled: boolean; cdnDeliveryDomain: string | null; protocols: string[] } };
    };
    expect(updateBody.created).toBe(false);
    expect(updateBody.chain.relay?.cdnFallbackEnabled).toBe(true);
    expect(updateBody.chain.relay?.cdnDeliveryDomain).toBe("cdn.example.test");
    expect(updateBody.chain.relay?.protocols).toContain("whitelist bypass");
  });

  test("POST /api/chains/:id/relay provisions pending user subscribers on create and existing pair", async () => {
    const app = createApp(db, env, {
      users: {
        sshExec: async () => ({ stdout: "", stderr: "", code: 0 }),
      },
    });
    const entryId = seedProfile("entry-pending", "198.51.100.44");
    const exitId = seedProfile("exit-pending", "203.0.113.44");

    const createChainRes = await app.request("/api/chains", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: `${SESSION_COOKIE}=session-token`,
      },
      body: JSON.stringify({ name: "Pending users chain", vpnProfileIds: [entryId, exitId] }),
    });
    const chain = (await createChainRes.json()) as { id: number };

    const userBeforePair = crypto.randomUUID();
    const tokenBefore = crypto.randomUUID();
    db.query(
      `INSERT INTO vpn_users (id, name, subscription_token, enabled, traffic_limit_bytes, expire_at)
       VALUES (?, ?, ?, 1, 0, 0)`,
    ).run(userBeforePair, "BeforePair", tokenBefore);
    db.query(
      `INSERT INTO vpn_user_chains (user_id, chain_id, relay_subscriber_id) VALUES (?, ?, NULL)`,
    ).run(userBeforePair, chain.id);

    const createRelayRes = await app.request(`/api/chains/${chain.id}/relay`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: `${SESSION_COOKIE}=session-token`,
      },
      body: JSON.stringify({}),
    });
    expect(createRelayRes.status).toBe(201);
    const createRelayBody = (await createRelayRes.json()) as { created: boolean };
    expect(createRelayBody.created).toBe(true);

    const linkBefore = db
      .query<{ relay_subscriber_id: number | null }, [string, number]>(
        "SELECT relay_subscriber_id FROM vpn_user_chains WHERE user_id = ? AND chain_id = ?",
      )
      .get(userBeforePair, chain.id);
    expect(linkBefore?.relay_subscriber_id).not.toBeNull();

    const userExistingPair = crypto.randomUUID();
    const tokenExisting = crypto.randomUUID();
    db.query(
      `INSERT INTO vpn_users (id, name, subscription_token, enabled, traffic_limit_bytes, expire_at)
       VALUES (?, ?, ?, 1, 0, 0)`,
    ).run(userExistingPair, "ExistingPair", tokenExisting);
    db.query(
      `INSERT INTO vpn_user_chains (user_id, chain_id, relay_subscriber_id) VALUES (?, ?, NULL)`,
    ).run(userExistingPair, chain.id);

    const existingRelayRes = await app.request(`/api/chains/${chain.id}/relay`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: `${SESSION_COOKIE}=session-token`,
      },
      body: JSON.stringify({}),
    });
    expect(existingRelayRes.status).toBe(200);
    const existingRelayBody = (await existingRelayRes.json()) as { created: boolean };
    expect(existingRelayBody.created).toBe(false);

    const linkExisting = db
      .query<{ relay_subscriber_id: number | null }, [string, number]>(
        "SELECT relay_subscriber_id FROM vpn_user_chains WHERE user_id = ? AND chain_id = ?",
      )
      .get(userExistingPair, chain.id);
    expect(linkExisting?.relay_subscriber_id).not.toBeNull();
  });

  test("POST /api/chains/:id/relay rejects 1-hop chains and invalid CDN config", async () => {
    const app = createApp(db, env);
    const p1 = seedProfile("single", "198.51.100.11");
    const p2 = seedProfile("exit", "203.0.113.21");

    const singleRes = await app.request("/api/chains", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: `${SESSION_COOKIE}=session-token` },
      body: JSON.stringify({ name: "Single hop", vpnProfileIds: [p1] }),
    });
    const singleChain = (await singleRes.json()) as { id: number };

    const badHopRes = await app.request(`/api/chains/${singleChain.id}/relay`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: `${SESSION_COOKIE}=session-token` },
      body: JSON.stringify({}),
    });
    expect(badHopRes.status).toBe(400);

    const twoHopRes = await app.request("/api/chains", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: `${SESSION_COOKIE}=session-token` },
      body: JSON.stringify({ name: "Two hop", vpnProfileIds: [p1, p2] }),
    });
    const twoHop = (await twoHopRes.json()) as { id: number };

    const badCdnRes = await app.request(`/api/chains/${twoHop.id}/relay`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: `${SESSION_COOKIE}=session-token` },
      body: JSON.stringify({ cdnFallback: { enabled: true, deliveryDomain: "" } }),
    });
    expect(badCdnRes.status).toBe(400);
  });

  test("relay pair created via /api/relay-pairs automatically surfaces in GET /api/chains with subscribers", async () => {
    const app = createApp(db, env);
    const entryId = seedProfile("ru-node", "198.51.100.30");
    const exitId = seedProfile("eu-node", "203.0.113.40");

    const createPairRes = await app.request("/api/relay-pairs", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: `${SESSION_COOKIE}=session-token` },
      body: JSON.stringify({
        name: "ru-to-eu",
        entryProfileId: entryId,
        exitProfileId: exitId,
        config: {
          entryAddresses: { ipv4: "198.51.100.30" },
          exitAddresses: { ipv4: "203.0.113.40", wanInterface: "ens3" },
        },
      }),
    });
    expect(createPairRes.status).toBe(201);
    const { relayPair } = (await createPairRes.json()) as { relayPair: { id: number } };

    // Add a subscriber
    const subRes = await app.request(`/api/relay-pairs/${relayPair.id}/subscribers`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: `${SESSION_COOKIE}=session-token` },
      body: JSON.stringify({ displayName: "alice-phone" }),
    });
    expect(subRes.status).toBe(201);

    const listChainsRes = await app.request("/api/chains", {
      headers: { Cookie: `${SESSION_COOKIE}=session-token` },
    });
    expect(listChainsRes.status).toBe(200);
    const chains = (await listChainsRes.json()) as Array<{
      name: string;
      vpnProfileIds: number[];
      relay?: { relayPairId: number; subscriberCount: number };
    }>;
    expect(chains.length).toBe(1);
    expect(chains[0].name).toBe("ru-to-eu");
    expect(chains[0].vpnProfileIds).toEqual([entryId, exitId]);
    expect(chains[0].relay?.relayPairId).toBe(relayPair.id);
    expect(chains[0].relay?.subscriberCount).toBe(1);
  });

  test("migrate() backfills existing relay_pairs into chains idempotently", () => {
    const entryId = seedProfile("legacy-ru", "198.51.100.50");
    const exitId = seedProfile("legacy-eu", "203.0.113.60");
    db.query(
      `INSERT INTO relay_pairs (name, entry_profile_id, exit_profile_id, config_json)
       VALUES (?, ?, ?, ?)`,
    ).run(
      "legacy-pair",
      entryId,
      exitId,
      JSON.stringify({
        name: "legacy-pair",
        entryAddresses: { ipv4: "198.51.100.50" },
        exitAddresses: { ipv4: "203.0.113.60" },
      }),
    );

    migrate(db);
    migrate(db); // idempotent

    const chains = db.query<{ name: string }, []>("SELECT name FROM chains").all();
    expect(chains).toEqual([{ name: "legacy-pair" }]);
  });
});
