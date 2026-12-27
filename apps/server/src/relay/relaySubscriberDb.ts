import type { Database } from "bun:sqlite";
import { listRelaySubscriberSummaries } from "../db/relaySubscriberSecrets";

export type RelaySubscriberRow = {
  display_name: string;
  token: string;
  disabled: number;
};

export function listRelaySubscribers(db: Database, relayPairId: number): RelaySubscriberRow[] {
  return listRelaySubscriberSummaries(db, relayPairId);
}