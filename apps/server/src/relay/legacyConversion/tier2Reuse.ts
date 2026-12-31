import type { Database } from "bun:sqlite";
import { backboneLinkKey } from "../isolation";
import type { RelayPairConfig } from "../types";
import {
  TIER2_XHTTP_INTERNAL_PORT,
  TIER2_XHTTP_TLS_PORT,
} from "../xrayTieredBackbone/constants";
import type { PairAllocatedPorts } from "../types";

export function conversionReusesLegacyTier2Vhost(config: RelayPairConfig): boolean {
  return config.legacyConversion?.reuseLegacyTier2Vhost === true;
}

/** Isolated backbone may use tier2 only after legacy units are retired (state done). */
export function conversionTier2LadderEnabled(config: RelayPairConfig): boolean {
  if (!conversionReusesLegacyTier2Vhost(config)) return true;
  return config.legacyConversion?.state === "done";
}

export function applyLegacyTier2PortPins(allocated: PairAllocatedPorts): PairAllocatedPorts {
  const entry = { ...allocated.entry };
  const exit = { ...allocated.exit };
  const pin = (
    bucket: typeof entry,
    purpose: string,
    port: number,
    protocol: "tcp" | "udp",
    bindScope: "public" | "loopback",
  ) => {
    const prev = bucket[purpose];
    bucket[purpose] = {
      port,
      protocol,
      bindScope,
      purpose,
      ...(prev ? {} : {}),
    };
  };
  pin(entry, "bb_tier2_xhttp_tls", TIER2_XHTTP_TLS_PORT, "tcp", "public");
  pin(exit, "bb_tier2_xhttp_tls", TIER2_XHTTP_TLS_PORT, "tcp", "public");
  pin(entry, "bb_tier2_xhttp_internal", TIER2_XHTTP_INTERNAL_PORT, "tcp", "loopback");
  pin(exit, "bb_tier2_xhttp_internal", TIER2_XHTTP_INTERNAL_PORT, "tcp", "loopback");
  return { ...allocated, entry, exit };
}

export function exitApplyPlanTouchesNginx(files: Iterable<string>): boolean {
  for (const p of files) {
    if (p.includes("nginx") && p.endsWith(".conf")) return true;
    if (p.includes("systemctl reload nginx")) return true;
  }
  return false;
}

/** Persist legacy tier2 pins in host_port_allocations so stage apply cannot re-randomize them. */
export function persistLegacyTier2PortPinsInDb(
  db: Database,
  pairId: number,
  entryProfileId: number,
  exitProfileId: number,
): void {
  const bbKey = backboneLinkKey(entryProfileId, exitProfileId);
  const pins: { purpose: string; port: number }[] = [
    { purpose: "bb_tier2_xhttp_tls", port: TIER2_XHTTP_TLS_PORT },
    { purpose: "bb_tier2_xhttp_internal", port: TIER2_XHTTP_INTERNAL_PORT },
  ];
  const tx = db.transaction(() => {
    for (const { purpose, port } of pins) {
      db.query(
        `UPDATE host_port_allocations SET port = ? WHERE relay_pair_id = ? AND purpose = ?`,
      ).run(port, pairId, purpose);
      db.query(
        `UPDATE host_port_allocations SET port = ? WHERE backbone_link_key = ? AND purpose = ?`,
      ).run(port, bbKey, purpose);
    }
  });
  tx();
}

export function remoteScriptTouchesNginx(script: string): boolean {
  if (exitApplyPlanTouchesNginx([script])) return true;
  const lowered = script.toLowerCase();
  return (
    /certbot|letsencrypt|acme\.sh/.test(lowered) ||
    /systemctl\s+(reload|restart|start|enable)\s+nginx/.test(lowered) ||
    (/\bnginx\s+-t\b/.test(lowered) && /systemctl\s+reload\s+nginx/.test(lowered)) ||
    /vpn-manager-acme/.test(lowered) ||
    /write_acme_vhost|reload_nginx=1/.test(lowered) ||
    /cat\s*>[^<\n]*\/etc\/nginx\//.test(lowered)
  );
}

export function conversionStageScriptsTouchNginx(scripts: string[]): boolean {
  return scripts.some((s) => remoteScriptTouchesNginx(s));
}