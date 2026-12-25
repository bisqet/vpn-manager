import {
  HY2B_PORT,
  HY2_PORT,
  TCP_REALITY_PORT,
  TUIC_PORT,
  VISION_PORT,
  XHTTP_H3_PORT,
  XHTTP_REALITY_PORT,
  XHTTP_SELFSTEAL_PORT,
} from "./relayProfilePorts";
import { PROFILE_LABELS, type RelayProfileKind } from "./relayProfileNames";

/** Canonical ordered list of client protocol profiles the relay stack can expose. */
export const ALL_RELAY_PROFILE_KINDS = [
  "hysteria2",
  "hysteria2b",
  "tuic",
  "vision",
  "tcpReality",
  "xhttpH3",
  "xhttpSelfsteal",
  "xhttpReality",
  "xhttp",
  "cdn",
] as const satisfies readonly RelayProfileKind[];

export type CatalogRelayProfileKind = (typeof ALL_RELAY_PROFILE_KINDS)[number];

export type RelayProfileCatalogEntry = {
  kind: RelayProfileKind;
  key: RelayProfileKind;
  label: string;
  transport: string;
  defaultPorts: number[];
  role: string;
};

const CATALOG_META: Record<CatalogRelayProfileKind, Omit<RelayProfileCatalogEntry, "kind" | "key" | "label">> = {
  hysteria2: {
    transport: "Hysteria2 / QUIC",
    defaultPorts: [HY2_PORT],
    role: "Primary UDP entry path with Salamander obfuscation.",
  },
  hysteria2b: {
    transport: "Hysteria2 / QUIC",
    defaultPorts: [HY2B_PORT],
    role: "Backup UDP entry listener with separate obfuscation password.",
  },
  tuic: {
    transport: "TUIC / QUIC",
    defaultPorts: [TUIC_PORT],
    role: "QUIC-based entry compatible with sing-box and Clash Meta clients.",
  },
  vision: {
    transport: "VLESS + REALITY / TCP",
    defaultPorts: [VISION_PORT],
    role: "Vision flow TCP profile on the exit sing-box sidecar.",
  },
  tcpReality: {
    transport: "VLESS + REALITY / TCP",
    defaultPorts: [TCP_REALITY_PORT],
    role: "Dedicated TCP REALITY inbound when panel keys are present.",
  },
  xhttpH3: {
    transport: "VLESS + TLS / XHTTP H3",
    defaultPorts: [XHTTP_H3_PORT],
    role: "Exit Xray xHTTP over HTTP/3 when VLESS encryption material is configured.",
  },
  xhttpSelfsteal: {
    transport: "VLESS + REALITY / XHTTP",
    defaultPorts: [XHTTP_SELFSTEAL_PORT],
    role: "REALITY xHTTP profile that self-steals from the exit TLS front.",
  },
  xhttpReality: {
    transport: "VLESS + REALITY / XHTTP",
    defaultPorts: [XHTTP_REALITY_PORT],
    role: "REALITY xHTTP profile with managed panel keys.",
  },
  xhttp: {
    transport: "VLESS / XHTTP",
    defaultPorts: [XHTTP_REALITY_PORT],
    role: "Legacy/plain xHTTP client profile kept for compatibility in share bundles.",
  },
  cdn: {
    transport: "VLESS + TLS / CDN",
    defaultPorts: [443],
    role: "CDN-delivered whitelist bypass entry when CDN fallback is enabled.",
  },
};

export function listRelayProfileCatalog(): RelayProfileCatalogEntry[] {
  return ALL_RELAY_PROFILE_KINDS.map((kind) => ({
    kind,
    key: kind,
    label: PROFILE_LABELS[kind],
    ...CATALOG_META[kind],
  }));
}

export function isRelayProfileKind(value: string): value is RelayProfileKind {
  return (ALL_RELAY_PROFILE_KINDS as readonly string[]).includes(value);
}

export function parseRelayProfileKindList(values: unknown): RelayProfileKind[] | null {
  if (values === null || values === undefined) {
    return null;
  }
  if (!Array.isArray(values)) {
    return null;
  }
  const out: RelayProfileKind[] = [];
  for (const item of values) {
    if (typeof item !== "string" || !isRelayProfileKind(item)) {
      return null;
    }
    if (!out.includes(item)) {
      out.push(item);
    }
  }
  return out;
}