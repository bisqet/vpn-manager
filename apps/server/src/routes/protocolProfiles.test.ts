import { beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { SESSION_COOKIE } from "../auth/cookie";
import { migrate } from "../db/migrate";
import type { Env } from "../env";
import { createApp } from "../index";
import { serializeChainEnabledRelayProfileKinds } from "../relay/chainEnabledRelayProfiles";
import { withDefaultRelayConfig } from "../relay/defaults";
import { relayPairConfigSchema } from "../relay/types";
import { buildProtocolProfilesCatalog } from "./protocolProfiles";
import { createCdnEndpoint } from "../cdnEndpoints/db";
import { prepareProtectedDb } from "../testHelpers/protectedSeed";
import { seedTestSession } from "../testHelpers/session";

const env: Env = {
  port: 3000,
  databasePath: ":memory:",
  masterKey: new Uint8Array(32).fill(3),
};

describe("protocolProfilesRoutes", () => {
  let db: Database;

  beforeEach(() => {
    db = new Database(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    migrate(db);
    db.query("INSERT INTO users (username, password_hash) VALUES (?, ?)").run("alice", "hash");
    seedTestSession(db, { token: "session-token", userId: 1, expiresAt: Date.now() + 60_000 });
  });

  test("GET /api/protocol-profiles returns catalog entries", async () => {
    const app = createApp(db, env);
    const res = await app.request("/api/protocol-profiles", {
      headers: { cookie: `${SESSION_COOKIE}=session-token` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { profiles: Array<{ kind: string; label: string }> };
    expect(body.profiles.length).toBeGreaterThan(5);
    expect(body.profiles.some((p) => p.kind === "hysteria2")).toBe(true);
  });

  function seedVpnProfile(label: string, host: string): number {
    const res = db
      .query(
        `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
         VALUES (?, ?, 22, 'root', ?, ?)`,
      )
      .run(label, host, new Uint8Array(1), new Uint8Array(1));
    return Number(res.lastInsertRowid);
  }

  function seedTwoHopChainWithRelay(
    configPatch: Parameters<typeof withDefaultRelayConfig>[0],
  ): { chainId: number } {
    const entryId = seedVpnProfile("entry", "198.51.100.10");
    const exitId = seedVpnProfile("exit", "203.0.113.20");
    const chainId = Number(db.query("INSERT INTO chains (name) VALUES ('cdn-chain')").run().lastInsertRowid);
    db.query("INSERT INTO chain_hops (chain_id, position, vpn_profile_id) VALUES (?, 0, ?)").run(
      chainId,
      entryId,
    );
    db.query("INSERT INTO chain_hops (chain_id, position, vpn_profile_id) VALUES (?, 1, ?)").run(
      chainId,
      exitId,
    );
    const configJson = JSON.stringify(relayPairConfigSchema.parse(withDefaultRelayConfig(configPatch)));
    db.query(
      `INSERT INTO relay_pairs (name, entry_profile_id, exit_profile_id, config_json, secrets_ciphertext, secrets_nonce)
       VALUES ('cdn-chain', ?, ?, ?, ?, ?)`,
    ).run(entryId, exitId, configJson, new Uint8Array(1), new Uint8Array(2));
    db.query("UPDATE chains SET enabled_relay_profile_kinds = ? WHERE id = ?").run(
      serializeChainEnabledRelayProfileKinds(["cdn"]),
      chainId,
    );
    return { chainId };
  }

  test("whitelist bypass catalog lists effective CDN domain and provider from embedded config", () => {
    seedTwoHopChainWithRelay({
      name: "cdn-chain",
      entryAddresses: { ipv4: "198.51.100.10" },
      exitAddresses: { ipv4: "203.0.113.20" },
      cdnFallback: {
        enabled: true,
        provider: "vk-cdn",
        deliveryDomain: "edge.example.test",
        xhttpPath: "/assets/v2/abc",
      },
    });

    const catalog = buildProtocolProfilesCatalog(db);
    const cdnProfile = catalog.profiles.find((p) => p.kind === "cdn");
    expect(cdnProfile?.chains).toHaveLength(1);
    expect(cdnProfile?.chains[0]).toEqual({
      id: 1,
      name: "cdn-chain",
      cdnDeliveryDomain: "edge.example.test",
      cdnProviderLabel: "VK Cloud CDN",
    });
  });

  test("whitelist bypass catalog uses cdn_endpoints row when cdnEndpointId is set", () => {
    prepareProtectedDb(db, env.masterKey);
    const exitId = seedVpnProfile("exit-only", "203.0.113.30");
    const endpoint = createCdnEndpoint(db, {
      label: "Shared edge",
      provider: "yandex-cdn",
      originProfileId: exitId,
      deliveryDomain: "cdn-from-endpoint.example.test",
    });
    const entryId = seedVpnProfile("entry-2", "198.51.100.11");
    const chainId = Number(db.query("INSERT INTO chains (name) VALUES ('endpoint-chain')").run().lastInsertRowid);
    db.query("INSERT INTO chain_hops (chain_id, position, vpn_profile_id) VALUES (?, 0, ?)").run(
      chainId,
      entryId,
    );
    db.query("INSERT INTO chain_hops (chain_id, position, vpn_profile_id) VALUES (?, 1, ?)").run(
      chainId,
      exitId,
    );
    const endpointChainConfig = relayPairConfigSchema.parse(
      withDefaultRelayConfig({
        name: "endpoint-chain",
        entryAddresses: { ipv4: "198.51.100.11" },
        exitAddresses: { ipv4: "203.0.113.30" },
        cdnEndpointId: endpoint.id,
        cdnFallback: {
          enabled: true,
          provider: "custom",
          deliveryDomain: "stale-embedded.example.test",
        },
      }),
    );
    db.query(
      `INSERT INTO relay_pairs (name, entry_profile_id, exit_profile_id, config_json, secrets_ciphertext, secrets_nonce)
       VALUES ('endpoint-chain', ?, ?, ?, ?, ?)`,
    ).run(entryId, exitId, JSON.stringify(endpointChainConfig), new Uint8Array(1), new Uint8Array(2));
    db.query("UPDATE chains SET enabled_relay_profile_kinds = ? WHERE id = ?").run(
      serializeChainEnabledRelayProfileKinds(["cdn"]),
      chainId,
    );

    const catalog = buildProtocolProfilesCatalog(db);
    const cdnProfile = catalog.profiles.find((p) => p.kind === "cdn");
    const chainRef = cdnProfile?.chains.find((c) => c.name === "endpoint-chain");
    expect(chainRef?.cdnDeliveryDomain).toBe("cdn-from-endpoint.example.test");
    expect(chainRef?.cdnProviderLabel).toBe("Yandex Cloud CDN");
    expect(chainRef?.cdnDeliveryDomain).not.toBe("stale-embedded.example.test");
  });
});