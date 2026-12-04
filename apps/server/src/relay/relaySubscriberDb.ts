import type { Database } from "bun:sqlite";

export type RelaySubscriberRow = {
  display_name: string;
  token: string;
  disabled: number;
};

export function listRelaySubscribers(db: Database, relayPairId: number): RelaySubscriberRow[] {
  return db
    .query<RelaySubscriberRow, [number]>(
      `SELECT display_name, token, disabled FROM relay_subscribers WHERE relay_pair_id = ? ORDER BY id`,
    )
    .all(relayPairId);
}