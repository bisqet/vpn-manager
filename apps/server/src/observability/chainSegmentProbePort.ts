import type { Database } from "bun:sqlite";
import { TIER1_REALITY_PORT } from "../relay/xrayTieredBackbone/constants";

function isValidTcpProbePort(port: unknown): port is number {
  return typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65535;
}

function exitBackbonePortFromConfigJson(configJson: string): number | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(configJson);
  } catch {
    parsed = {};
  }
  if (!parsed || typeof parsed !== "object") {
    return null;
  }
  const allocatedPorts = (parsed as { allocatedPorts?: unknown }).allocatedPorts;
  if (!allocatedPorts || typeof allocatedPorts !== "object") {
    return null;
  }
  const exit = (allocatedPorts as { exit?: unknown }).exit;
  if (!exit || typeof exit !== "object") {
    return null;
  }
  const exitPorts = exit as Record<string, unknown>;
  const tier1 = exitPorts.bb_tier1_reality;
  if (tier1 && typeof tier1 === "object") {
    const port = (tier1 as { port?: unknown }).port;
    if (isValidTcpProbePort(port)) {
      return port;
    }
  }
  const tier2 = exitPorts.bb_tier2_xhttp_tls;
  if (tier2 && typeof tier2 === "object") {
    const port = (tier2 as { port?: unknown }).port;
    if (isValidTcpProbePort(port)) {
      return port;
    }
  }
  return null;
}

const DEFAULT_GENERIC_PROBE_PORT = 443;

export function resolveChainSegmentProbePort(
  db: Database,
  segment: { fromProfileId: number; toProfileId: number },
): number {
  const row = db
    .query<{ config_json: string }, [number, number]>(
      `SELECT config_json FROM relay_pairs
       WHERE entry_profile_id = ? AND exit_profile_id = ?
       ORDER BY id ASC LIMIT 1`,
    )
    .get(segment.fromProfileId, segment.toProfileId);

  if (!row) {
    return DEFAULT_GENERIC_PROBE_PORT;
  }

  const fromConfig = exitBackbonePortFromConfigJson(row.config_json);
  if (fromConfig !== null) {
    return fromConfig;
  }

  return TIER1_REALITY_PORT;
}