import type { Database } from "bun:sqlite";
import { activeCdnFallback } from "../relay/cdnFallback/schema";
import type { RelayPairConfig } from "../relay/types";
import type { MonitoredTargetId } from "./types";

export type ProbeTarget = MonitoredTargetId & {
  label: string;
  host: string;
  port: number;
  probeUrl: string | null;
};

export function listMonitoredTargets(db: Database): ProbeTarget[] {
  const targets: ProbeTarget[] = [];

  const profiles = db
    .query<{ id: number; label: string; host: string; ssh_port: number; panel_hostname: string | null }, []>(
      `SELECT id, label, host, ssh_port, panel_hostname FROM vpn_profiles ORDER BY id`,
    )
    .all();
  for (const p of profiles) {
    targets.push({
      kind: "vpn_profile",
      id: String(p.id),
      label: p.label || `VPN #${p.id}`,
      host: p.host,
      port: p.ssh_port,
      probeUrl: null,
    });
  }

  const pairs = db
    .query<{ id: number; entry_profile_id: number; exit_profile_id: number; config_json: string }, []>(
      `SELECT id, entry_profile_id, exit_profile_id, config_json FROM relay_pairs
       WHERE stopped_at IS NULL
       ORDER BY id`,
    )
    .all();

  const profileMap = new Map(profiles.map((p) => [p.id, p]));

  for (const pair of pairs) {
    const entry = profileMap.get(pair.entry_profile_id);
    const exit = profileMap.get(pair.exit_profile_id);
    const pairLabel = `Relay pair #${pair.id}`;
    if (entry) {
      targets.push({
        kind: "relay_entry",
        id: String(pair.id),
        label: `${pairLabel} (entry)`,
        host: entry.host,
        port: entry.ssh_port,
        probeUrl: null,
      });
    }
    if (exit) {
      targets.push({
        kind: "relay_exit",
        id: String(pair.id),
        label: `${pairLabel} (exit)`,
        host: exit.host,
        port: exit.ssh_port,
        probeUrl: null,
      });
    }

    let config: RelayPairConfig;
    try {
      config = JSON.parse(pair.config_json) as RelayPairConfig;
    } catch {
      continue;
    }
    const cdn = activeCdnFallback(config);
    if (cdn?.deliveryDomain) {
      targets.push({
        kind: "cdn_fallback",
        id: String(pair.id),
        label: `${pairLabel} CDN (${cdn.deliveryDomain})`,
        host: cdn.deliveryDomain,
        port: 443,
        probeUrl: `https://${cdn.deliveryDomain}${cdn.xhttpPath || "/"}`,
      });
    }
  }

  return targets;
}