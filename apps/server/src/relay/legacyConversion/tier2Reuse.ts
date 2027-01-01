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

/** Legacy tier2 vhost on :2083 — conversion never writes isolated nginx for these paths. */
export const LEGACY_CONVERSION_TIER2_NGINX_CONF_PATHS = [
  "/etc/vpn-relay/tier2-nginx.conf",
  "/etc/nginx/sites-enabled/backbone-tls",
] as const;

/** Isolated backbone tier2 ladder: enabled after subscription switch (clients use isolated stack). */
export function conversionTier2LadderEnabled(config: RelayPairConfig): boolean {
  if (!conversionReusesLegacyTier2Vhost(config)) return true;
  const st = config.legacyConversion?.state;
  return st === "switched" || st === "done";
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
  if (
    /certbot|letsencrypt|acme\.sh/.test(lowered) ||
    /systemctl\s+(reload|restart|start|enable)\s+nginx/.test(lowered) ||
    /\bnginx\s+-t\b/.test(lowered) ||
    /vpn-manager-acme|write_acme_vhost|reload_nginx=1/.test(lowered) ||
    /(?:cat\s*>|rm\s+-f|mv\s+)[^;\n]*\/etc\/nginx\//.test(lowered)
  ) {
    return true;
  }
  const forBackupRestore = script.match(/for f in ([^;]+);\s*do[\s\S]*?cp -a "\$src" "\$f"/);
  if (forBackupRestore && /\/etc\/nginx\//.test(forBackupRestore[1]!)) return true;
  if (
    /grep\s+-E\s+'\^\(present\|absent\)\s+\/etc\/nginx\//.test(script) &&
    /reload_nginx=1/.test(script)
  ) {
    return true;
  }
  return false;
}

export function conversionStageScriptsTouchNginx(scripts: string[]): boolean {
  return scripts.some((s) => remoteScriptTouchesNginx(s));
}