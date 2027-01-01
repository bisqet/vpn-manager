import type { Database } from "bun:sqlite";
import { xrayCdnStatsPort } from "../relayStatsConfig";
import {
  AWG_PORT,
  HY2_PORT,
  HY2B_PORT,
  TCP_REALITY_PORT,
  TUIC_PORT,
  VISION_PORT,
  XHTTP_H3_PORT,
  XHTTP_REALITY_PORT,
  XHTTP_SELFSTEAL_PORT,
} from "../relayProfilePorts";
import {
  BACKBONE_API_PORT,
  BACKBONE_ACTIVE_PROBE_PORT,
  BACKBONE_TIER_PROBE_BASE_PORT,
  BACKBONE_UDP_HY2_LISTEN_PORT,
  BACKBONE_UDP_TUIC_LISTEN_PORT,
  RU_HUB_SOCKS_PORT,
  TIER1_REALITY_PORT,
  TIER2_XHTTP_INTERNAL_PORT,
  TIER2_XHTTP_TLS_PORT,
  UDP_BRIDGE_HY2_SOCKS_PORT,
  UDP_BRIDGE_TUIC_SOCKS_PORT,
} from "../xrayTieredBackbone/constants";
import { getProtectedPortsForProfile, loadUsedPortKeys } from "../portAllocator";
import { embeddedCdnPairsOnExit } from "../cdnFallback/domains";

/** Panel / x-ui / subscription / CDN ports that must stay free during conversion allocation. */
const HOST_INFRA_BUSY_TCP = new Set([
  2053, 2096, 443, 8443, 8790, 30815, 34963, 20443, 20444, TIER2_XHTTP_TLS_PORT,
]);

/** Legacy tiered pair listeners (Pair-style defaults) treated as busy on both hosts where applicable. */
export function legacyTieredDefaultBusyKeys(side: "entry" | "exit"): Set<string> {
  const keys = new Set<string>();
  const add = (protocol: "tcp" | "udp", port: number) => keys.add(`${protocol}:${port}`);

  if (side === "entry") {
    add("udp", HY2_PORT);
    add("udp", HY2B_PORT);
    add("udp", XHTTP_H3_PORT);
    add("udp", AWG_PORT);
    add("udp", TUIC_PORT);
    add("tcp", XHTTP_REALITY_PORT);
    add("tcp", VISION_PORT);
    add("tcp", XHTTP_SELFSTEAL_PORT);
    add("tcp", TCP_REALITY_PORT);
    add("tcp", TIER2_XHTTP_TLS_PORT);
    add("tcp", TIER1_REALITY_PORT);
    add("tcp", BACKBONE_API_PORT);
    add("tcp", BACKBONE_ACTIVE_PROBE_PORT);
    for (let i = 0; i < 6; i++) add("tcp", BACKBONE_TIER_PROBE_BASE_PORT + i);
    add("tcp", UDP_BRIDGE_HY2_SOCKS_PORT);
    add("tcp", UDP_BRIDGE_TUIC_SOCKS_PORT);
  } else {
    add("udp", 443);
    add("udp", HY2B_PORT);
    add("udp", TUIC_PORT);
    add("udp", BACKBONE_UDP_HY2_LISTEN_PORT);
    add("udp", BACKBONE_UDP_TUIC_LISTEN_PORT);
    add("tcp", TIER1_REALITY_PORT);
    add("tcp", TIER2_XHTTP_TLS_PORT);
    add("tcp", TIER2_XHTTP_INTERNAL_PORT);
    add("tcp", VISION_PORT);
    add("tcp", TCP_REALITY_PORT);
    add("tcp", XHTTP_H3_PORT);
    add("tcp", 8443);
    add("tcp", RU_HUB_SOCKS_PORT);
    add("tcp", BACKBONE_API_PORT);
  }

  for (const port of HOST_INFRA_BUSY_TCP) {
    add("tcp", port);
  }
  return keys;
}

export function busyKeysForProfileDuringConversion(
  db: Database,
  profileId: number,
  side: "entry" | "exit",
  externallyBusy?: Set<string>,
): Set<string> {
  const keys = new Set(legacyTieredDefaultBusyKeys(side));
  const protectedPorts = getProtectedPortsForProfile(db, profileId);
  for (const port of protectedPorts.tcp) keys.add(`tcp:${port}`);
  for (const port of protectedPorts.udp) keys.add(`udp:${port}`);
  const used = loadUsedPortKeys(db, profileId);
  for (const k of used) keys.add(k);
  if (side === "exit") {
    for (const p of embeddedCdnPairsOnExit(db, profileId)) {
      const port = p.cdnFallback.xrayCdnListenPort;
      if (port > 0) {
        keys.add(`tcp:${port}`);
        keys.add(`tcp:${xrayCdnStatsPort(port)}`);
      }
    }
    const rows = db
      .query<{ listen_port: number }, [number]>("SELECT listen_port FROM cdn_endpoints WHERE origin_profile_id = ?")
      .all(profileId);
    for (const row of rows) {
      if (row.listen_port > 0) {
        keys.add(`tcp:${row.listen_port}`);
        keys.add(`tcp:${xrayCdnStatsPort(row.listen_port)}`);
      }
    }
  }
  if (externallyBusy) {
    for (const k of externallyBusy) keys.add(k);
  }
  return keys;
}