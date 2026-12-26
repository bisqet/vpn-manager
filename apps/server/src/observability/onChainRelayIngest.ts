import type { Database } from "bun:sqlite";
import { ingestJournalSection, loadObservabilityJournalState } from "./onChainCursorStore";
import { buildJournalReadSection, parseDelimitedSections } from "./onChainJournalScript";
import { relayEntryOnChainUnits, relayExitOnChainUnits } from "./relayOnChainUnits";
import { relayPairConfigSchema } from "../relay/types";
import { buildRelayRenderContext } from "../relay/relayRenderContext";
import {
  newOnChainAggregateDelta,
  parseOnChainLogBatch,
  type OnChainAggregateDelta,
} from "./onChainLogParser";
import { recordDistributedProfileOnChainDelta } from "./onChainRecord";
import type { DistributedProfileKind } from "./distributedProfileAggregate";

function renderCtxForPair(db: Database, relayPairId: number) {
  const row = db
    .query<{ config_json: string; entry_profile_id: number; exit_profile_id: number }, [number]>(
      "SELECT config_json, entry_profile_id, exit_profile_id FROM relay_pairs WHERE id = ?",
    )
    .get(relayPairId);
  if (!row) return undefined;
  const config = relayPairConfigSchema.parse(JSON.parse(row.config_json));
  if (!config.allocatedPorts) return undefined;
  return buildRelayRenderContext({
    pairId: relayPairId,
    entryProfileId: row.entry_profile_id,
    exitProfileId: row.exit_profile_id,
    config,
  });
}

export function buildRelayExitOnChainLogProbeSnippet(db: Database, relayPairId: number): string {
  const key = `relay:${relayPairId}:exit`;
  const state = loadObservabilityJournalState(db, key);
  const ctx = renderCtxForPair(db, relayPairId);
  return buildJournalReadSection({
    sectionKey: "onchain_exit_logs",
    units: relayExitOnChainUnits(ctx),
    cursor: state.journalCursor,
  });
}

export function buildRelayEntryOnChainLogProbeSnippet(db: Database, relayPairId: number): string {
  const key = `relay:${relayPairId}:entry`;
  const state = loadObservabilityJournalState(db, key);
  const ctx = renderCtxForPair(db, relayPairId);
  return buildJournalReadSection({
    sectionKey: "onchain_entry_logs",
    units: relayEntryOnChainUnits(ctx),
    cursor: state.journalCursor,
  });
}

function mergeProfileDeltas(a: OnChainAggregateDelta, b: OnChainAggregateDelta): OnChainAggregateDelta {
  const out = newOnChainAggregateDelta();
  const mergeSide = (src: OnChainAggregateDelta) => {
    for (const [kind, counts] of src.profile) {
      const cur = out.profile.get(kind) ?? { requests: 0, failures: 0, errors: {} };
      cur.requests += counts.requests;
      cur.failures += counts.failures;
      for (const [e, c] of Object.entries(counts.errors)) {
        cur.errors[e] = (cur.errors[e] ?? 0) + c;
      }
      out.profile.set(kind as DistributedProfileKind, cur);
    }
  };
  mergeSide(a);
  mergeSide(b);
  return out;
}

function ingestRelaySide(opts: {
  db: Database;
  relayPairId: number;
  side: "exit" | "entry";
  sections: Record<string, string>;
  engine: "xray" | "singbox";
}): OnChainAggregateDelta {
  const sectionKey = opts.side === "exit" ? "onchain_exit_logs" : "onchain_entry_logs";
  const cursorKey = `${sectionKey}_cursor`;
  const sourceKey = `relay:${opts.relayPairId}:${opts.side}`;
  const { newLines } = ingestJournalSection({
    db: opts.db,
    sourceKey,
    logBody: opts.sections[sectionKey] ?? "",
    cursorBody: opts.sections[cursorKey] ?? "",
  });
  return parseOnChainLogBatch(newLines.join("\n"), {
    engine: opts.engine,
    requireAuthentication: true,
  });
}

export function ingestRelayOnChainFromProbeStdout(opts: {
  db: Database;
  relayPairId: number;
  stdout: string;
  nowMs: number;
}): void {
  if (!opts.stdout.includes("===SECTION:onchain_")) return;
  const sections = parseDelimitedSections(opts.stdout);
  const exitDelta = ingestRelaySide({
    db: opts.db,
    relayPairId: opts.relayPairId,
    side: "exit",
    sections,
    engine: "xray",
  });
  const entryDelta = ingestRelaySide({
    db: opts.db,
    relayPairId: opts.relayPairId,
    side: "entry",
    sections,
    engine: "singbox",
  });
  const merged = mergeProfileDeltas(exitDelta, entryDelta);
  recordDistributedProfileOnChainDelta({
    db: opts.db,
    relayPairId: opts.relayPairId,
    nowMs: opts.nowMs,
    delta: merged,
  });
}