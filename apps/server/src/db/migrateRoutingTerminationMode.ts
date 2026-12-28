import type { Database } from "bun:sqlite";

function hasColumn(db: Database, table: string, column: string): boolean {
  const cols = db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all();
  return cols.some((c) => c.name === column);
}

export function migrateRoutingTerminationModeIfNeeded(db: Database): void {
  if (hasColumn(db, "routing_profiles", "termination_mode")) {
    return;
  }

  db.exec("ALTER TABLE routing_profiles ADD COLUMN termination_mode TEXT NOT NULL DEFAULT 'exit_only'");
  db.exec(
    `UPDATE routing_profiles SET termination_mode = 'exit_only' WHERE termination_mode IS NULL OR termination_mode = ''`,
  );
}