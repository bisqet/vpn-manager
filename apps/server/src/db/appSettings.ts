import type { Database } from "bun:sqlite";
import { parseProcessAppSettingsSeed } from "../env";
import {
  generateWebBasePathSegment,
  normalizeWebBasePathSlug,
} from "../security/webBasePath";

export type AppSettingsDto = {
  acmeEmail: string;
  vpnSshEnabled: boolean;
  sshKnownHostsFile: string | null;
  webBasePath: string;
  ipAllowlist: string;
  totpEnabled: boolean;
  updatedAt: string;
};

type AppSettingsRow = {
  acme_email: string;
  vpn_ssh_enabled: number;
  ssh_known_hosts_file: string | null;
  web_base_path: string;
  ip_allowlist: string;
  totp_enabled: number;
  updated_at: string;
};

function rowToDto(row: AppSettingsRow): AppSettingsDto {
  return {
    acmeEmail: row.acme_email,
    vpnSshEnabled: row.vpn_ssh_enabled === 1,
    sshKnownHostsFile: row.ssh_known_hosts_file,
    webBasePath: row.web_base_path ?? "",
    ipAllowlist: row.ip_allowlist ?? "",
    totpEnabled: row.totp_enabled === 1,
    updatedAt: row.updated_at,
  };
}

const SELECT_APP_SETTINGS = `SELECT acme_email, vpn_ssh_enabled, ssh_known_hosts_file,
  COALESCE(web_base_path, '') AS web_base_path,
  COALESCE(ip_allowlist, '') AS ip_allowlist,
  COALESCE(totp_enabled, 0) AS totp_enabled,
  updated_at
  FROM app_settings WHERE id = 1`;

function bootstrapFromEnv(db: Database): void {
  const seed = parseProcessAppSettingsSeed();
  const acme = seed.acmeEmail ?? "";
  const kh = seed.sshKnownHostsFile ?? null;
  let webBase = "";
  const envWeb = process.env.WEB_BASE_PATH?.trim();
  if (envWeb && envWeb.toLowerCase() !== "auto" && envWeb !== "/") {
    webBase = normalizeWebBasePathSlug(envWeb);
  } else if (envWeb?.toLowerCase() === "auto") {
    webBase = generateWebBasePathSegment();
  }
  const ipAllowlist = process.env.IP_ALLOWLIST?.trim() ?? "";
  const now = new Date().toISOString();
  db.run(
    `INSERT INTO app_settings (id, acme_email, vpn_ssh_enabled, ssh_known_hosts_file, web_base_path, ip_allowlist, totp_enabled, updated_at)
     VALUES (1, ?, ?, ?, ?, ?, 0, ?)`,
    [acme, seed.vpnSshEnabled ? 1 : 0, kh, webBase, ipAllowlist, now],
  );
}

/** When WEB_BASE_PATH=auto and DB path empty, persist a generated segment. */
export function ensureAutoWebBasePath(db: Database): void {
  const envWeb = process.env.WEB_BASE_PATH?.trim();
  if (envWeb?.toLowerCase() !== "auto") return;
  const row = db
    .query<{ web_base_path: string }, []>("SELECT COALESCE(web_base_path, '') AS web_base_path FROM app_settings WHERE id = 1")
    .get();
  if (!row) return;
  if (row.web_base_path.trim() !== "") return;
  const segment = generateWebBasePathSegment();
  db.run(`UPDATE app_settings SET web_base_path = ?, updated_at = ? WHERE id = 1`, [
    segment,
    new Date().toISOString(),
  ]);
}

/** Ensures row id=1 exists (bootstrap from process.env if missing), then returns it. */
export function getAppSettings(db: Database): AppSettingsDto {
  const row = db.query<AppSettingsRow, []>(SELECT_APP_SETTINGS).get();
  if (!row) {
    bootstrapFromEnv(db);
    return getAppSettings(db);
  }
  return rowToDto(row);
}

export function putTestAppSettings(
  db: Database,
  row: {
    acmeEmail: string;
    vpnSshEnabled: boolean;
    sshKnownHostsFile: string | null;
    webBasePath?: string;
    ipAllowlist?: string;
    totpEnabled?: boolean;
  },
): void {
  const now = new Date().toISOString();
  db.run(
    `INSERT INTO app_settings (id, acme_email, vpn_ssh_enabled, ssh_known_hosts_file, web_base_path, ip_allowlist, totp_enabled, updated_at)
     VALUES (1, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       acme_email = excluded.acme_email,
       vpn_ssh_enabled = excluded.vpn_ssh_enabled,
       ssh_known_hosts_file = excluded.ssh_known_hosts_file,
       web_base_path = excluded.web_base_path,
       ip_allowlist = excluded.ip_allowlist,
       totp_enabled = excluded.totp_enabled,
       updated_at = excluded.updated_at`,
    [
      row.acmeEmail,
      row.vpnSshEnabled ? 1 : 0,
      row.sshKnownHostsFile,
      row.webBasePath ?? "",
      row.ipAllowlist ?? "",
      row.totpEnabled ? 1 : 0,
      now,
    ],
  );
}

export type AppSettingsPatch = {
  acmeEmail?: string;
  vpnSshEnabled?: boolean;
  sshKnownHostsFile?: string | null;
  webBasePath?: string;
  ipAllowlist?: string;
};

export function patchAppSettings(db: Database, patch: AppSettingsPatch): AppSettingsDto {
  const current = getAppSettings(db);
  const next = {
    acmeEmail: patch.acmeEmail !== undefined ? patch.acmeEmail.trim() : current.acmeEmail,
    vpnSshEnabled: patch.vpnSshEnabled !== undefined ? patch.vpnSshEnabled : current.vpnSshEnabled,
    sshKnownHostsFile:
      patch.sshKnownHostsFile !== undefined
        ? patch.sshKnownHostsFile === null || patch.sshKnownHostsFile.trim() === ""
          ? null
          : patch.sshKnownHostsFile.trim()
        : current.sshKnownHostsFile,
    webBasePath:
      patch.webBasePath !== undefined
        ? patch.webBasePath.trim() === "" || patch.webBasePath.trim() === "/"
          ? ""
          : normalizeWebBasePathSlug(patch.webBasePath)
        : current.webBasePath,
    ipAllowlist:
      patch.ipAllowlist !== undefined ? patch.ipAllowlist.trim() : current.ipAllowlist,
  };
  const now = new Date().toISOString();
  db.run(
    `UPDATE app_settings SET acme_email = ?, vpn_ssh_enabled = ?, ssh_known_hosts_file = ?,
     web_base_path = ?, ip_allowlist = ?, updated_at = ? WHERE id = 1`,
    [
      next.acmeEmail,
      next.vpnSshEnabled ? 1 : 0,
      next.sshKnownHostsFile,
      next.webBasePath,
      next.ipAllowlist,
      now,
    ],
  );
  return getAppSettings(db);
}

export function regenerateWebBasePath(db: Database): AppSettingsDto {
  const segment = generateWebBasePathSegment();
  const now = new Date().toISOString();
  db.run(`UPDATE app_settings SET web_base_path = ?, updated_at = ? WHERE id = 1`, [segment, now]);
  return getAppSettings(db);
}