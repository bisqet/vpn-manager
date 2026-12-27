import { apiFetch } from "./client";
import type { ChainRelaySummary } from "../components/ChainRelayPanel";

/** Keys on each GET /api/chains array item when `relay` is absent (keep in sync with server contract test). */
export const CHAIN_LIST_ITEM_KEYS = [
  "id",
  "name",
  "vpnProfileIds",
  "hops",
  "enabledRelayProfileKinds",
] as const;

/** Keys on each hop object in GET /api/chains (keep in sync with server contract test). */
export const CHAIN_HOP_KEYS = ["id", "position", "vpnProfileId", "label"] as const;

export type ChainHop = {
  id: number;
  position: number;
  vpnProfileId: number;
  label: string;
};

export type Chain = {
  id: number;
  name: string;
  vpnProfileIds: number[];
  hops: ChainHop[];
  /** Null means all catalog protocol profiles are enabled (server default). */
  enabledRelayProfileKinds: string[] | null;
  relay?: ChainRelaySummary;
};

export type ChainWritePayload = {
  name: string;
  vpnProfileIds: number[];
  enabledRelayProfileKinds?: string[] | null;
};

export const chainsQueryKey = ["chains"] as const;

export function fetchChains() {
  return apiFetch<Chain[]>("/api/chains");
}

export function chainRouteLabel(chain: Pick<Chain, "hops">): string {
  if (chain.hops.length === 0) return "No servers";
  const labels = chain.hops
    .slice()
    .sort((a, b) => a.position - b.position)
    .map((h) => h.label.trim())
    .filter((label) => label.length > 0);
  if (labels.length === 0) return "No servers";
  return labels.join(" → ");
}