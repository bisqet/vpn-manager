import type { EffectiveBackboneNetworkMode } from "../../vpn/networkEnvironment";
import type { BackboneTierId } from "./tiers";

export type BackboneTierFamily = "free" | "censored" | "both";

export type BackboneTierDef = {
  id: BackboneTierId;
  family: BackboneTierFamily;
  probeNumber: number | null;
};

/** Censored-only tiers (existing ladder). */
export const CENSORED_BACKBONE_TIER_IDS = [
  "tier1-reality",
  "tier2-xhttp-tls",
  "tier3-hy2",
  "tier4-tuic",
  "tier5-reverse",
  "tier6-cdn",
] as const;

/** Free-internet low-latency ladder (Hy2/TUIC ids alias censored tier3/4). */
export const FREE_BACKBONE_TIER_IDS = [
  "free1-ss2022",
  "free2-vless-tls",
  "free3-hy2",
  "free4-tuic",
  "free5-vless-grpc",
] as const;

export const TIER_CATALOG: Record<BackboneTierId, BackboneTierDef> = {
  "tier1-reality": { id: "tier1-reality", family: "censored", probeNumber: 1 },
  "tier2-xhttp-tls": { id: "tier2-xhttp-tls", family: "censored", probeNumber: 2 },
  "tier3-hy2": { id: "tier3-hy2", family: "both", probeNumber: 3 },
  "tier4-tuic": { id: "tier4-tuic", family: "both", probeNumber: 4 },
  "tier5-reverse": { id: "tier5-reverse", family: "censored", probeNumber: 5 },
  "tier6-cdn": { id: "tier6-cdn", family: "censored", probeNumber: null },
  "free1-ss2022": { id: "free1-ss2022", family: "free", probeNumber: 6 },
  "free2-vless-tls": { id: "free2-vless-tls", family: "free", probeNumber: 7 },
  "free3-hy2": { id: "free3-hy2", family: "free", probeNumber: 3 },
  "free4-tuic": { id: "free4-tuic", family: "free", probeNumber: 4 },
  "free5-vless-grpc": { id: "free5-vless-grpc", family: "free", probeNumber: 8 },
};

const FREE_LADDER_PRIORITY: BackboneTierId[] = [
  "free1-ss2022",
  "free2-vless-tls",
  "free3-hy2",
  "free4-tuic",
  "free5-vless-grpc",
];

const CENSORED_LADDER_HEAD: BackboneTierId[] = [
  "tier5-reverse",
  "tier3-hy2",
  "tier1-reality",
  "tier4-tuic",
];

export function backbonePurposesForMode(
  mode: EffectiveBackboneNetworkMode,
  opts?: { includeChainGateway?: boolean },
): Set<string> {
  const purposes = new Set<string>();
  const always = [
    "bb_tier3_hy2",
    "bb_tier3_hy2_socks",
    "bb_tier4_tuic",
    "bb_tier4_tuic_socks",
    "bb_xray_api",
    "bb_active_probe_socks",
    "bb_ru_hub_socks",
    "bb_xray_api_in",
  ];
  for (const p of always) purposes.add(p);

  if (opts?.includeChainGateway) {
    for (const p of ["bb_chain_socks", "bb_chain_dial_local", "bb_chain_gw"]) purposes.add(p);
  }

  const censoredOnly = [
    "bb_tier1_reality",
    "bb_tier2_xhttp_tls",
    "bb_tier2_xhttp_internal",
    "bb_tier5_reverse",
    "bb_tier6_cdn",
    "bb_tier5_portal_in",
  ];
  const freeOnly = ["bb_free1_ss2022", "bb_free2_vless_tls", "bb_free5_vless_grpc"];

  if (mode === "censored") {
    for (const p of censoredOnly) purposes.add(p);
  } else if (mode === "free") {
    for (const p of freeOnly) purposes.add(p);
    for (const p of censoredOnly) purposes.add(p);
  } else {
    for (const p of censoredOnly) purposes.add(p);
    for (const p of freeOnly) purposes.add(p);
  }

  const maxProbe = mode === "free" ? 8 : mode === "censored" ? 5 : 8;
  for (let n = 1; n <= maxProbe; n++) {
    purposes.add(`bb_tier_probe_${n}`);
  }
  return purposes;
}

export function tiersForEffectiveMode(
  mode: EffectiveBackboneNetworkMode,
  opts: { tier2Enabled: boolean; cdnEnabled: boolean; freeTlsTiersEnabled?: boolean },
): BackboneTierId[] {
  if (mode === "free") {
    const freeTls = opts.freeTlsTiersEnabled !== false;
    return FREE_LADDER_PRIORITY.filter((t) =>
      freeTls ? true : t !== "free2-vless-tls" && t !== "free5-vless-grpc",
    );
  }
  const ladder: BackboneTierId[] = [...CENSORED_LADDER_HEAD];
  if (opts.tier2Enabled) {
    const afterHy2 = ladder.indexOf("tier3-hy2");
    ladder.splice(afterHy2 + 1, 0, "tier2-xhttp-tls");
  }
  if (opts.cdnEnabled) {
    ladder.push("tier6-cdn");
  }
  if (mode === "censored") {
    return ladder;
  }
  const freeTls = opts.freeTlsTiersEnabled !== false;
  const freeLadder = FREE_LADDER_PRIORITY.filter((t) =>
    freeTls ? true : t !== "free2-vless-tls" && t !== "free5-vless-grpc",
  );
  // auto: union (8 unique physical tiers; hy2/tuic appear once as tier3/tier4)
  const union: BackboneTierId[] = [...freeLadder];
  for (const t of ladder) {
    if (t === "tier3-hy2" || t === "tier4-tuic") continue;
    if (!union.includes(t)) union.push(t);
  }
  return union;
}

export function tierFamilyOf(id: BackboneTierId): BackboneTierFamily {
  return TIER_CATALOG[id]?.family ?? "censored";
}

export function isFreeFamilyTier(id: BackboneTierId): boolean {
  const f = tierFamilyOf(id);
  return f === "free" || f === "both";
}

export function isCensoredFamilyTier(id: BackboneTierId): boolean {
  const f = tierFamilyOf(id);
  return f === "censored" || f === "both";
}