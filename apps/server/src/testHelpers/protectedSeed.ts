import type { Database } from "bun:sqlite";
import { migrateTestDatabase, testMasterKey } from "../db/testDatabase";
import { insertVpnUserWithToken } from "../db/vpnUserTokens";
import { insertRelaySubscriber } from "../db/relaySubscriberSecrets";

export const DEFAULT_TEST_MASTER_KEY = testMasterKey();

export function prepareProtectedDb(db: Database, masterKey: Uint8Array = DEFAULT_TEST_MASTER_KEY): void {
  migrateTestDatabase(db, masterKey);
}

export function seedVpnUser(
  db: Database,
  input: {
    id: string;
    name: string;
    subscriptionToken: string;
    enabled?: boolean;
  },
): void {
  insertVpnUserWithToken(db, {
    id: input.id,
    name: input.name,
    subscriptionToken: input.subscriptionToken,
    enabled: input.enabled ?? true,
  });
}

function ensureRelayPairRow(db: Database, relayPairId: number): void {
  db.query(
    `INSERT OR IGNORE INTO vpn_profiles (id, label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
     VALUES (1, 'entry', 'entry.test', 22, 'root', x'00', x'00'),
            (2, 'exit', 'exit.test', 22, 'root', x'00', x'00')`,
  ).run();
  db.query(
    `INSERT OR IGNORE INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json)
     VALUES (?, 'test-pair', 1, 2, '{}')`,
  ).run(relayPairId);
}

export function seedRelaySubscriber(
  db: Database,
  input: {
    relayPairId: number;
    displayName: string;
    token: string;
    linksB64Lines?: string;
    xrayJson?: string;
    singboxJson?: string;
    clashJson?: string | null;
    disabled?: number;
    id?: number;
  },
): number {
  ensureRelayPairRow(db, input.relayPairId);
  const id = insertRelaySubscriber(db, {
    relayPairId: input.relayPairId,
    displayName: input.displayName,
    token: input.token,
    linksB64Lines: input.linksB64Lines ?? "",
    xrayJson: input.xrayJson ?? "{}",
    singboxJson: input.singboxJson ?? "{}",
    clashJson: input.clashJson ?? null,
    disabled: input.disabled ?? 0,
  });
  if (input.id !== undefined) {
    db.query("UPDATE relay_subscribers SET id = ? WHERE id = ?").run(input.id, id);
  }
  return input.id ?? id;
}