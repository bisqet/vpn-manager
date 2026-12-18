import type { Database } from "bun:sqlite";
import { decryptVpnPassword, encryptVpnPassword } from "../crypto/vpnSecret";
import {
  DEFAULT_MONITORING_CONFIG_JSON,
  type DiscordMonitoringConfigJson,
} from "../monitoring/types";
import { maskBotToken, maskChannelId, maskWebhookUrl } from "../monitoring/secretMask";

type Row = {
  enabled: number;
  webhook_url_ciphertext: Uint8Array | null;
  webhook_url_nonce: Uint8Array | null;
  bot_token_ciphertext: Uint8Array | null;
  bot_token_nonce: Uint8Array | null;
  channel_id: string;
  probe_interval_sec: number;
  alert_threshold: number;
  alert_cooldown_sec: number;
  config_json: string;
  updated_at: string;
};

export type DiscordMonitoringSecrets = {
  webhookUrl: string | null;
  botToken: string | null;
};

export type DiscordMonitoringDto = {
  enabled: boolean;
  webhookUrlConfigured: boolean;
  webhookUrlMasked: string | null;
  botTokenConfigured: boolean;
  botTokenMasked: string | null;
  channelId: string;
  channelIdMasked: string;
  probeIntervalSec: number;
  alertThreshold: number;
  alertCooldownSec: number;
  config: DiscordMonitoringConfigJson;
  updatedAt: string;
};

function parseConfigJson(raw: string): DiscordMonitoringConfigJson {
  try {
    const parsed = JSON.parse(raw) as DiscordMonitoringConfigJson;
    return {
      ...DEFAULT_MONITORING_CONFIG_JSON,
      ...parsed,
      events: { ...DEFAULT_MONITORING_CONFIG_JSON.events, ...parsed.events },
      resourceThresholds: {
        ...DEFAULT_MONITORING_CONFIG_JSON.resourceThresholds,
        ...parsed.resourceThresholds,
      },
    };
  } catch {
    return DEFAULT_MONITORING_CONFIG_JSON;
  }
}

function rowSelect(db: Database): Row | null {
  return db
    .query<Row, []>(
      `SELECT enabled, webhook_url_ciphertext, webhook_url_nonce, bot_token_ciphertext, bot_token_nonce,
              channel_id, probe_interval_sec, alert_threshold, alert_cooldown_sec, config_json, updated_at
       FROM discord_monitoring WHERE id = 1`,
    )
    .get();
}

async function decryptOptional(
  masterKey: Uint8Array,
  ciphertext: Uint8Array | null,
  nonce: Uint8Array | null,
): Promise<string | null> {
  if (!ciphertext || !nonce) return null;
  return decryptVpnPassword(masterKey, ciphertext, nonce);
}

export async function getDiscordMonitoringSecrets(
  db: Database,
  masterKey: Uint8Array,
): Promise<{ row: Row | null; secrets: DiscordMonitoringSecrets }> {
  const row = rowSelect(db);
  if (!row) {
    return { row: null, secrets: { webhookUrl: null, botToken: null } };
  }
  const webhookUrl = await decryptOptional(masterKey, row.webhook_url_ciphertext, row.webhook_url_nonce);
  const botToken = await decryptOptional(masterKey, row.bot_token_ciphertext, row.bot_token_nonce);
  return { row, secrets: { webhookUrl, botToken } };
}

export async function getDiscordMonitoringDto(
  db: Database,
  masterKey: Uint8Array,
): Promise<DiscordMonitoringDto> {
  const { row, secrets } = await getDiscordMonitoringSecrets(db, masterKey);
  if (!row) {
    return {
      enabled: false,
      webhookUrlConfigured: false,
      webhookUrlMasked: null,
      botTokenConfigured: false,
      botTokenMasked: null,
      channelId: "",
      channelIdMasked: "",
      probeIntervalSec: 20,
      alertThreshold: 2,
      alertCooldownSec: 300,
      config: DEFAULT_MONITORING_CONFIG_JSON,
      updatedAt: new Date(0).toISOString(),
    };
  }
  return {
    enabled: row.enabled === 1,
    webhookUrlConfigured: Boolean(secrets.webhookUrl),
    webhookUrlMasked: secrets.webhookUrl ? maskWebhookUrl(secrets.webhookUrl) : null,
    botTokenConfigured: Boolean(secrets.botToken),
    botTokenMasked: secrets.botToken ? maskBotToken(secrets.botToken) : null,
    channelId: row.channel_id,
    channelIdMasked: row.channel_id ? maskChannelId(row.channel_id) : "",
    probeIntervalSec: row.probe_interval_sec,
    alertThreshold: row.alert_threshold,
    alertCooldownSec: row.alert_cooldown_sec,
    config: parseConfigJson(row.config_json),
    updatedAt: row.updated_at,
  };
}

export type DiscordMonitoringPut = {
  enabled?: boolean;
  webhookUrl?: string | null;
  botToken?: string | null;
  channelId?: string;
  probeIntervalSec?: number;
  alertThreshold?: number;
  alertCooldownSec?: number;
  config?: Partial<DiscordMonitoringConfigJson>;
};

function clampInt(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

export async function putDiscordMonitoring(
  db: Database,
  masterKey: Uint8Array,
  put: DiscordMonitoringPut,
): Promise<DiscordMonitoringDto> {
  const current = await getDiscordMonitoringSecrets(db, masterKey);
  const row = current.row;
  const enabled = put.enabled !== undefined ? put.enabled : row?.enabled === 1;
  const probeIntervalSec = clampInt(
    put.probeIntervalSec ?? row?.probe_interval_sec ?? 20,
    5,
    600,
  );
  const alertThreshold = clampInt(put.alertThreshold ?? row?.alert_threshold ?? 2, 1, 20);
  const alertCooldownSec = clampInt(
    put.alertCooldownSec ?? row?.alert_cooldown_sec ?? 300,
    60,
    86400,
  );
  const channelId = put.channelId !== undefined ? put.channelId.trim() : (row?.channel_id ?? "");
  const config = put.config
    ? {
        ...parseConfigJson(row?.config_json ?? "{}"),
        ...put.config,
        events: put.config.events
          ? { ...parseConfigJson(row?.config_json ?? "{}").events, ...put.config.events }
          : parseConfigJson(row?.config_json ?? "{}").events,
      }
    : parseConfigJson(row?.config_json ?? "{}");

  let webhookCt = row?.webhook_url_ciphertext ?? null;
  let webhookNonce = row?.webhook_url_nonce ?? null;
  if (put.webhookUrl !== undefined) {
    const v = put.webhookUrl?.trim() ?? "";
    if (v === "") {
      webhookCt = null;
      webhookNonce = null;
    } else {
      const enc = await encryptVpnPassword(masterKey, v);
      webhookCt = enc.ciphertext;
      webhookNonce = enc.nonce;
    }
  }

  let botCt = row?.bot_token_ciphertext ?? null;
  let botNonce = row?.bot_token_nonce ?? null;
  if (put.botToken !== undefined) {
    const v = put.botToken?.trim() ?? "";
    if (v === "") {
      botCt = null;
      botNonce = null;
    } else {
      const enc = await encryptVpnPassword(masterKey, v);
      botCt = enc.ciphertext;
      botNonce = enc.nonce;
    }
  }

  const now = new Date().toISOString();
  db.run(
    `INSERT INTO discord_monitoring (
      id, enabled, webhook_url_ciphertext, webhook_url_nonce, bot_token_ciphertext, bot_token_nonce,
      channel_id, probe_interval_sec, alert_threshold, alert_cooldown_sec, config_json, updated_at
    ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      enabled = excluded.enabled,
      webhook_url_ciphertext = excluded.webhook_url_ciphertext,
      webhook_url_nonce = excluded.webhook_url_nonce,
      bot_token_ciphertext = excluded.bot_token_ciphertext,
      bot_token_nonce = excluded.bot_token_nonce,
      channel_id = excluded.channel_id,
      probe_interval_sec = excluded.probe_interval_sec,
      alert_threshold = excluded.alert_threshold,
      alert_cooldown_sec = excluded.alert_cooldown_sec,
      config_json = excluded.config_json,
      updated_at = excluded.updated_at`,
    [
      enabled ? 1 : 0,
      webhookCt,
      webhookNonce,
      botCt,
      botNonce,
      channelId,
      probeIntervalSec,
      alertThreshold,
      alertCooldownSec,
      JSON.stringify(config),
      now,
    ],
  );
  return getDiscordMonitoringDto(db, masterKey);
}