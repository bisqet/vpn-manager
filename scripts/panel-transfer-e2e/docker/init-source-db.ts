#!/usr/bin/env bun
/**
 * One-shot DB seed for source panel container (production paths).
 */
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { migrate } from "../../../apps/server/src/db/migrate";
import { hashPassword } from "../../../apps/server/src/auth/password";
import { decodeMasterKey } from "../../../apps/server/src/crypto/masterKey";
import { attachFieldCodec } from "../../../apps/server/src/db/fieldCodec";
import {
  findVpnUserIdBySubscriptionToken,
  insertVpnUserWithToken,
} from "../../../apps/server/src/db/vpnUserTokens";
import {
  ensureHashColumns,
  finalizeDatabaseSecrets,
} from "../../../apps/server/src/db/migrateSecretFields";

const E2E_ADMIN_USER = "panel-e2e-admin";
const E2E_ADMIN_PASS = "panel-e2e-admin-pass";
const E2E_SUB_TOKEN = "e2e-sub-token-aaaaaaaaaaaa";

function loadEnvFile(path: string): Record<string, string> {
  const out: Record<string, string> = {};
  const text = readFileSync(path, "utf8");
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    out[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
  }
  return out;
}

const envPath = "/etc/vpn-manager/env";
const env = loadEnvFile(envPath);
const dbPath = env.DATABASE_PATH ?? "/var/lib/vpn-manager/vpn-manager.sqlite";
const masterKey = decodeMasterKey(env.VPN_MANAGER_MASTER_KEY ?? "");

const db = new Database(dbPath);
db.exec("PRAGMA foreign_keys = ON;");
migrate(db);
attachFieldCodec(db, masterKey);
ensureHashColumns(db);

db.query(`UPDATE app_settings SET vpn_ssh_enabled = 1 WHERE id = 1`).run();

const hash = await hashPassword(E2E_ADMIN_PASS);
const existing = db
  .query<{ id: number }, [string]>(`SELECT id FROM users WHERE username = ?`)
  .get(E2E_ADMIN_USER);
if (!existing) {
  db.query(`INSERT INTO users (username, password_hash) VALUES (?, ?)`).run(
    E2E_ADMIN_USER,
    hash,
  );
}

if (!findVpnUserIdBySubscriptionToken(db, E2E_SUB_TOKEN)) {
  insertVpnUserWithToken(db, {
    id: "e2e-vpn-user-1",
    name: "e2e-subscriber",
    subscriptionToken: E2E_SUB_TOKEN,
    enabled: true,
  });
}

finalizeDatabaseSecrets(db, masterKey);

const webSlug = (process.env.WEB_BASE_PATH ?? process.env.PANEL_E2E_WEB_SLUG ?? "e2epanel").replace(/^\/+|\/+$/g, "");
const panelHost = process.env.PANEL_E2E_PANEL_HOST ?? "panel-source.example.test";
const panelPort = Number(process.env.PANEL_E2E_PANEL_PORT ?? 2053);
const portSegment = panelPort === 443 ? "" : `:${panelPort}`;
const primaryPublicUrl = `https://${panelHost}${portSegment}/${webSlug}/`;

const plane = db.query<{ role: string }, []>(`SELECT role FROM panel_control_plane WHERE id = 1`).get();
if (plane && plane.role !== "primary") {
  db.query(
    `UPDATE panel_control_plane SET role = 'primary', standby_source_url = NULL, last_fenced_reason = NULL, primary_public_panel_url = ?, updated_at = datetime('now') WHERE id = 1`,
  ).run(primaryPublicUrl);
} else {
  db.query(
    `UPDATE panel_control_plane SET primary_public_panel_url = ?, updated_at = datetime('now') WHERE id = 1`,
  ).run(primaryPublicUrl);
}

db.close();

export const E2E_SUBSCRIPTION_TOKEN = E2E_SUB_TOKEN;
export { E2E_ADMIN_USER, E2E_ADMIN_PASS, dbPath, masterKey };