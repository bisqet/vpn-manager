/**
 * Incremental journal read state: cursor + line dedup across overlapping polls.
 */

export type OnChainJournalState = {
  journalCursor: string | null;
  recentFingerprints: string[];
};

export const MAX_FINGERPRINT_RING = 4096;

export function fingerprintLogLine(line: string): string {
  const trimmed = line.trim();
  if (!trimmed) return "";
  // Strip leading timestamps / journal priority prefixes for stable dedup.
  const normalized = trimmed
    .replace(/^\d{4}[-/]\d{2}[-/]\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d+)?(Z)?\s*/i, "")
    .replace(/^[A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\S+\s+\S+:\s*/i, "")
    .replace(/^\[[A-Z]+\]\s*\[[^\]]+\]\s*/i, "");
  return normalized;
}

export function parseJournalStateJson(raw: string | null | undefined): OnChainJournalState {
  if (!raw?.trim()) {
    return { journalCursor: null, recentFingerprints: [] };
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") {
      return { journalCursor: null, recentFingerprints: [] };
    }
    const cursor = (parsed as { journalCursor?: unknown }).journalCursor;
    const fps = (parsed as { recentFingerprints?: unknown }).recentFingerprints;
    const recentFingerprints = Array.isArray(fps)
      ? fps.filter((x): x is string => typeof x === "string" && x.length > 0).slice(-MAX_FINGERPRINT_RING)
      : [];
    return {
      journalCursor: typeof cursor === "string" && cursor.trim() ? cursor.trim() : null,
      recentFingerprints,
    };
  } catch {
    return { journalCursor: null, recentFingerprints: [] };
  }
}

export function serializeJournalState(state: OnChainJournalState): string {
  return JSON.stringify({
    journalCursor: state.journalCursor,
    recentFingerprints: state.recentFingerprints.slice(-MAX_FINGERPRINT_RING),
  });
}

export function filterNewLogLines(
  lines: string[],
  state: OnChainJournalState,
): { newLines: string[]; nextState: OnChainJournalState } {
  const seen = new Set(state.recentFingerprints);
  const newLines: string[] = [];
  const added: string[] = [];
  for (const line of lines) {
    const fp = fingerprintLogLine(line);
    if (!fp) continue;
    if (seen.has(fp)) continue;
    seen.add(fp);
    newLines.push(line);
    added.push(fp);
  }
  const merged = [...state.recentFingerprints, ...added];
  const recentFingerprints =
    merged.length > MAX_FINGERPRINT_RING
      ? merged.slice(merged.length - MAX_FINGERPRINT_RING)
      : merged;
  return {
    newLines,
    nextState: { ...state, recentFingerprints },
  };
}

export function extractJournalCursorFromScriptTail(tail: string): string | null {
  const trimmed = tail.trim();
  if (!trimmed) return null;
  for (const line of trimmed.split("\n")) {
    const m = /^cursor=(.+)$/.exec(line.trim());
    if (m?.[1]) return m[1].trim();
  }
  return null;
}