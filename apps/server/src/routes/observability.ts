import type { Database } from "bun:sqlite";
import { Hono } from "hono";
import { decryptRelaySecrets } from "../relay/relaySecretsCrypto";
import { relayPairConfigSchema } from "../relay/types";
import {
  listDistributedProfileMetrics,
  resetDistributedProfileMetrics,
} from "../observability/distributedProfileStore";
import { resolveEnabledDistributedProfileKinds } from "../observability/distributedProfileAggregate";
import type { RelayProfileKind } from "../relay/relayProfileNames";
import {
  ensureChainSegmentMetricRows,
  listChainTunnelSegments,
} from "../observability/chainSegmentList";
import {
  listChainSegmentMetricsForChain,
  rollupChainTunnelHealth,
} from "../observability/chainSegmentStore";
import { syncChainSegmentTunnelProbes } from "../observability/chainSegmentCollector";

type ObservabilityRoutesOptions = {
  masterKey: Uint8Array;
};

export function observabilityRoutes(db: Database, opts: ObservabilityRoutesOptions): Hono {
  const app = new Hono();

  app.get("/relay-pairs/:relayPairId/distributed-profiles", async (c) => {
    const relayPairId = Number(c.req.param("relayPairId"));
    if (!Number.isFinite(relayPairId)) return c.json({ error: "invalid relay pair id" }, 400);

    const pair = db
      .query<
        { config_json: string; secrets_ciphertext: Uint8Array | null; secrets_nonce: Uint8Array | null },
        [number]
      >(
        "SELECT config_json, secrets_ciphertext, secrets_nonce FROM relay_pairs WHERE id = ?",
      )
      .get(relayPairId);
    if (!pair) return c.json({ error: "not found" }, 404);
    if (!pair.secrets_ciphertext || !pair.secrets_nonce) {
      return c.json({ error: "relay pair secrets missing" }, 409);
    }

    let config;
    let secrets;
    try {
      config = relayPairConfigSchema.parse(JSON.parse(pair.config_json));
      secrets = await decryptRelaySecrets(opts.masterKey, pair.secrets_ciphertext, pair.secrets_nonce);
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : "invalid relay pair config" },
        500,
      );
    }

    const enabled = resolveEnabledDistributedProfileKinds(config, secrets);
    const nowMs = Date.now();
    const profiles = listDistributedProfileMetrics(db, relayPairId, enabled, nowMs);
    return c.json({ relayPairId, profiles, collectedAt: new Date(nowMs).toISOString() });
  });

  app.post("/relay-pairs/:relayPairId/distributed-profiles/reset", async (c) => {
    const relayPairId = Number(c.req.param("relayPairId"));
    if (!Number.isFinite(relayPairId)) return c.json({ error: "invalid relay pair id" }, 400);
    const body = (await c.req.json().catch(() => ({}))) as { kinds?: RelayProfileKind[] };
    const exists = db.query<{ id: number }, [number]>("SELECT id FROM relay_pairs WHERE id = ?").get(relayPairId);
    if (!exists) return c.json({ error: "not found" }, 404);
    resetDistributedProfileMetrics(db, relayPairId, body.kinds);
    return c.json({ ok: true });
  });

  app.get("/chains/:chainId/segment-tunnels", async (c) => {
    const chainId = Number(c.req.param("chainId"));
    if (!Number.isFinite(chainId)) return c.json({ error: "invalid chain id" }, 400);
    const chain = db.query<{ id: number }, [number]>("SELECT id FROM chains WHERE id = ?").get(chainId);
    if (!chain) return c.json({ error: "not found" }, 404);

    const allSegments = listChainTunnelSegments(db);
    ensureChainSegmentMetricRows(db, allSegments);
    const nowMs = Date.now();
    const segments = listChainSegmentMetricsForChain(db, chainId, allSegments, nowMs);
    const rollup = rollupChainTunnelHealth(segments);
    return c.json({
      chainId,
      hopCount: allSegments.find((s) => s.chainId === chainId)?.hopCount ?? segments.length + 1,
      segments,
      rollup,
      collectedAt: new Date(nowMs).toISOString(),
    });
  });

  app.post("/chains/:chainId/segment-tunnels/refresh", async (c) => {
    const chainId = Number(c.req.param("chainId"));
    if (!Number.isFinite(chainId)) return c.json({ error: "invalid chain id" }, 400);
    const chain = db.query<{ id: number }, [number]>("SELECT id FROM chains WHERE id = ?").get(chainId);
    if (!chain) return c.json({ error: "not found" }, 404);
    await syncChainSegmentTunnelProbes(db);
    const allSegments = listChainTunnelSegments(db);
    const nowMs = Date.now();
    const segments = listChainSegmentMetricsForChain(db, chainId, allSegments, nowMs);
    return c.json({
      chainId,
      segments,
      rollup: rollupChainTunnelHealth(segments),
      collectedAt: new Date(nowMs).toISOString(),
    });
  });

  return app;
}