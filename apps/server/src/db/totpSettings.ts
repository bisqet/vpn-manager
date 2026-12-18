import type { Database } from "bun:sqlite";
import { decryptVpnPassword, encryptVpnPassword } from "../crypto/vpnSecret";
import { buildOtpAuthUri, generateTotpSecretBase32, verifyTotpCode } from "../security/totp";

type TotpRow = {
  totp_enabled: number;
  totp_secret_ciphertext: Uint8Array | null;
  totp_secret_nonce: Uint8Array | null;
  totp_pending_ciphertext: Uint8Array | null;
  totp_pending_nonce: Uint8Array | null;
};

function loadTotpRow(db: Database): TotpRow | null {
  return db
    .query<TotpRow, []>(
      `SELECT totp_enabled,
        totp_secret_ciphertext, totp_secret_nonce,
        totp_pending_ciphertext, totp_pending_nonce
       FROM app_settings WHERE id = 1`,
    )
    .get();
}

export function isTotpEnabled(db: Database): boolean {
  return (loadTotpRow(db)?.totp_enabled ?? 0) === 1;
}

async function decryptSecret(
  masterKey: Uint8Array,
  ciphertext: Uint8Array | null,
  nonce: Uint8Array | null,
): Promise<string | null> {
  if (!ciphertext || !nonce) return null;
  return decryptVpnPassword(masterKey, ciphertext, nonce);
}

export async function beginTotpSetup(
  db: Database,
  masterKey: Uint8Array,
  accountName: string,
): Promise<{ secret: string; otpauthUri: string }> {
  const secret = generateTotpSecretBase32();
  const { ciphertext, nonce } = await encryptVpnPassword(masterKey, secret);
  db.run(
    `UPDATE app_settings SET totp_pending_ciphertext = ?, totp_pending_nonce = ?, updated_at = ? WHERE id = 1`,
    [ciphertext, nonce, new Date().toISOString()],
  );
  return { secret, otpauthUri: buildOtpAuthUri(secret, accountName) };
}

export async function confirmTotpEnable(db: Database, masterKey: Uint8Array, code: string): Promise<boolean> {
  const row = loadTotpRow(db);
  if (!row?.totp_pending_ciphertext || !row.totp_pending_nonce) return false;
  const secret = await decryptSecret(masterKey, row.totp_pending_ciphertext, row.totp_pending_nonce);
  if (!secret || !verifyTotpCode(secret, code)) return false;
  db.run(
    `UPDATE app_settings SET
      totp_enabled = 1,
      totp_secret_ciphertext = totp_pending_ciphertext,
      totp_secret_nonce = totp_pending_nonce,
      totp_pending_ciphertext = NULL,
      totp_pending_nonce = NULL,
      updated_at = ?
     WHERE id = 1`,
    [new Date().toISOString()],
  );
  return true;
}

export async function disableTotp(db: Database, masterKey: Uint8Array, code: string): Promise<boolean> {
  const row = loadTotpRow(db);
  if (!row?.totp_secret_ciphertext || !row.totp_secret_nonce) return false;
  const secret = await decryptSecret(masterKey, row.totp_secret_ciphertext, row.totp_secret_nonce);
  if (!secret || !verifyTotpCode(secret, code)) return false;
  db.run(
    `UPDATE app_settings SET
      totp_enabled = 0,
      totp_secret_ciphertext = NULL,
      totp_secret_nonce = NULL,
      totp_pending_ciphertext = NULL,
      totp_pending_nonce = NULL,
      updated_at = ?
     WHERE id = 1`,
    [new Date().toISOString()],
  );
  return true;
}

export async function verifyUserTotpCode(db: Database, masterKey: Uint8Array, code: string): Promise<boolean> {
  const row = loadTotpRow(db);
  if ((row?.totp_enabled ?? 0) !== 1) return true;
  if (!row.totp_secret_ciphertext || !row.totp_secret_nonce) return false;
  const secret = await decryptSecret(masterKey, row.totp_secret_ciphertext, row.totp_secret_nonce);
  if (!secret) return false;
  return verifyTotpCode(secret, code);
}