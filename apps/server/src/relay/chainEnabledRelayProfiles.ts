import type { Database } from "bun:sqlite";
import { resolveEnabledDistributedProfileKinds } from "../observability/distributedProfileAggregate";
import type { DistributedProfileKind } from "../observability/distributedProfileAggregate";
import type { RelayPairConfig, RelayPairSecrets } from "./types";
import { ALL_RELAY_PROFILE_KINDS, isRelayProfileKind, parseRelayProfileKindList } from "./relayProfileCatalog";
import { PROFILE_LABELS, type RelayProfileKind } from "./relayProfileNames";

export type StoredChainRelayProfileSelection = RelayProfileKind[] | null;

export function readChainEnabledRelayProfileKindsColumn(
  raw: string | null | undefined,
): StoredChainRelayProfileSelection {
  if (raw === null || raw === undefined || raw.trim() === "") {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    const list = parseRelayProfileKindList(parsed);
    if (list === null) {
      return null;
    }
    return list.length === 0 ? [] : list;
  } catch {
    return null;
  }
}

export function serializeChainEnabledRelayProfileKinds(
  kinds: StoredChainRelayProfileSelection,
): string | null {
  if (kinds === null) {
    return null;
  }
  return JSON.stringify(kinds);
}

export function loadChainEnabledRelayProfileKinds(
  db: Database,
  chainId: number,
): StoredChainRelayProfileSelection {
  const row = db
    .query<{ enabled_relay_profile_kinds: string | null }, [number]>(
      "SELECT enabled_relay_profile_kinds FROM chains WHERE id = ?",
    )
    .get(chainId);
  if (!row) {
    return null;
  }
  return readChainEnabledRelayProfileKindsColumn(row.enabled_relay_profile_kinds);
}

/** Operator-selected kinds; `null` means all catalog kinds (upgrade default). */
export function resolveSelectedRelayProfileKinds(
  stored: StoredChainRelayProfileSelection,
): Set<RelayProfileKind> {
  if (stored === null) {
    return new Set(ALL_RELAY_PROFILE_KINDS);
  }
  return new Set(stored);
}

export function resolveEffectiveRelayProfileKinds(opts: {
  stored: StoredChainRelayProfileSelection;
  config: RelayPairConfig;
  secrets: RelayPairSecrets;
}): Set<RelayProfileKind> {
  const selected = resolveSelectedRelayProfileKinds(opts.stored);
  const technical = resolveEnabledDistributedProfileKinds(opts.config, opts.secrets);
  const effective = new Set<RelayProfileKind>();
  for (const kind of selected) {
    if (kind === "xhttp" || technical.has(kind as DistributedProfileKind)) {
      effective.add(kind);
    }
  }
  return effective;
}

export function relayProfileKindsToLabels(kinds: Iterable<RelayProfileKind>): string[] {
  return [...kinds].map((k) => PROFILE_LABELS[k]);
}

export function includeRelayProfileKind(
  filter: ReadonlySet<RelayProfileKind> | undefined,
  kind: RelayProfileKind,
): boolean {
  return !filter || filter.has(kind);
}

export function validateStoredRelayProfileKindsInput(
  value: unknown,
): { ok: true; value: StoredChainRelayProfileSelection } | { ok: false; error: string } {
  if (value === null || value === undefined) {
    return { ok: true, value: null };
  }
  const parsed = parseRelayProfileKindList(value);
  if (parsed === null) {
    return { ok: false, error: "enabledRelayProfileKinds must be an array of protocol profile keys" };
  }
  if (parsed.length === 0) {
    return { ok: false, error: "At least one protocol profile must remain enabled" };
  }
  return { ok: true, value: parsed };
}

export function isKnownRelayProfileKind(value: string): boolean {
  return isRelayProfileKind(value);
}