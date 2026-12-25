import type { Database } from "bun:sqlite";
import {
  extractJournalCursorFromScriptTail,
  filterNewLogLines,
  parseJournalStateJson,
  serializeJournalState,
  type OnChainJournalState,
} from "./onChainLogState";

export function loadObservabilityJournalState(db: Database, sourceKey: string): OnChainJournalState {
  const row = db
    .query<{ journal_state_json: string }, [string]>(
      `SELECT journal_state_json FROM observability_log_cursors WHERE source_key = ?`,
    )
    .get(sourceKey);
  return parseJournalStateJson(row?.journal_state_json);
}

export function saveObservabilityJournalState(
  db: Database,
  sourceKey: string,
  state: OnChainJournalState,
): void {
  db.query(
    `INSERT INTO observability_log_cursors (source_key, journal_state_json, updated_at)
     VALUES (?, ?, datetime('now'))
     ON CONFLICT(source_key) DO UPDATE SET
       journal_state_json = excluded.journal_state_json,
       updated_at = datetime('now')`,
  ).run(sourceKey, serializeJournalState(state));
}

export function ingestJournalSection(opts: {
  db: Database;
  sourceKey: string;
  logBody: string;
  cursorBody: string;
}): { newLines: string[]; state: OnChainJournalState } {
  let state = loadObservabilityJournalState(opts.db, opts.sourceKey);
  const rawLines = opts.logBody.split("\n");
  const { newLines, nextState } = filterNewLogLines(rawLines, state);
  state = nextState;
  const cursor = extractJournalCursorFromScriptTail(opts.cursorBody);
  if (cursor) {
    state = { ...state, journalCursor: cursor };
  }
  saveObservabilityJournalState(opts.db, opts.sourceKey, state);
  return { newLines, state };
}