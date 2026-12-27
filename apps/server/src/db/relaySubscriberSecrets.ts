import type { Database } from "bun:sqlite";
import {
  decodeProtectedColumn,
  encodeProtectedColumn,
  hashTokenForLookup,
  getFieldCodec,
} from "./fieldCodec";

export const RELAY_SUBSCRIBER_LINKS_FIELD = "links_b64_lines";
export const RELAY_SUBSCRIBER_XRAY_FIELD = "xray_json";
export const RELAY_SUBSCRIBER_SINGBOX_FIELD = "singbox_json";
export const RELAY_SUBSCRIBER_CLASH_FIELD = "clash_json";
export const RELAY_SUBSCRIBER_AMNEZIA_FIELD = "amneziawg_config";

const AAD = {
  token: "relay_subscribers.token",
  links: "relay_subscribers.links_b64_lines",
  xray: "relay_subscribers.xray_json",
  singbox: "relay_subscribers.singbox_json",
  clash: "relay_subscribers.clash_json",
  amnezia: "relay_subscribers.amneziawg_config",
} as const;

export type RelaySubscriberPlain = {
  id?: number;
  relay_pair_id?: number;
  display_name: string;
  token: string;
  disabled: number;
  links_b64_lines: string;
  xray_json: string;
  singbox_json: string;
  clash_json: string | null;
  amneziawg_config: string | null;
  traffic_upload?: number;
  traffic_download?: number;
  traffic_total?: number;
  traffic_expire?: number;
};

type RelaySubscriberStored = {
  id: number;
  relay_pair_id: number;
  display_name: string;
  token: string;
  disabled: number;
  links_b64_lines: string;
  xray_json: string;
  singbox_json: string;
  clash_json: string | null;
  amneziawg_config: string | null;
  traffic_upload?: number;
  traffic_download?: number;
  traffic_total?: number;
  traffic_expire?: number;
};

export function decodeRelaySubscriberToken(db: Database, stored: string): string {
  return decodeProtectedColumn(db, AAD.token, stored)!;
}

export function decodeRelaySubscriberField(
  db: Database,
  field: keyof typeof AAD,
  stored: string | null,
): string | null {
  if (stored === null) return null;
  return decodeProtectedColumn(db, AAD[field], stored);
}

export function mapRelaySubscriberRow(db: Database, row: RelaySubscriberStored): RelaySubscriberPlain {
  return {
    id: row.id,
    relay_pair_id: row.relay_pair_id,
    display_name: row.display_name,
    token: decodeRelaySubscriberToken(db, row.token),
    disabled: row.disabled,
    links_b64_lines: decodeProtectedColumn(db, AAD.links, row.links_b64_lines)!,
    xray_json: decodeProtectedColumn(db, AAD.xray, row.xray_json)!,
    singbox_json: decodeProtectedColumn(db, AAD.singbox, row.singbox_json)!,
    clash_json: row.clash_json
      ? decodeProtectedColumn(db, AAD.clash, row.clash_json)
      : null,
    amneziawg_config: row.amneziawg_config
      ? decodeProtectedColumn(db, AAD.amnezia, row.amneziawg_config)
      : null,
    traffic_upload: row.traffic_upload,
    traffic_download: row.traffic_download,
    traffic_total: row.traffic_total,
    traffic_expire: row.traffic_expire,
  };
}

function encodeArtifactFields(
  db: Database,
  artifacts: {
    linksB64Lines: string;
    xrayJson: string;
    singboxJson: string;
    clashJson: string | null;
    amneziawgConfig?: string | null;
  },
): {
  links: string;
  xray: string;
  singbox: string;
  clash: string | null;
  amnezia: string | null;
} {
  return {
    links: encodeProtectedColumn(db, AAD.links, artifacts.linksB64Lines)!,
    xray: encodeProtectedColumn(db, AAD.xray, artifacts.xrayJson)!,
    singbox: encodeProtectedColumn(db, AAD.singbox, artifacts.singboxJson)!,
    clash: artifacts.clashJson
      ? encodeProtectedColumn(db, AAD.clash, artifacts.clashJson)
      : null,
    amnezia:
      artifacts.amneziawgConfig != null
        ? encodeProtectedColumn(db, AAD.amnezia, artifacts.amneziawgConfig)
        : null,
  };
}

export function upsertRelaySubscriberImportRow(
  db: Database,
  input: {
    relayPairId: number;
    displayName: string;
    token: string;
    linksB64Lines: string;
    xrayJson: string;
    singboxJson: string;
    clashJson: string | null;
    trafficUpload: number;
    trafficDownload: number;
    trafficTotal: number;
    trafficExpire: number;
  },
): void {
  const existingId = db
    .query<{ id: number }, [number, string]>(
      "SELECT id FROM relay_subscribers WHERE relay_pair_id = ? AND token_hash = ?",
    )
    .get(input.relayPairId, hashTokenForLookup(db, input.token));
  if (existingId) {
    db.query(
      `UPDATE relay_subscribers SET
         traffic_upload = ?,
         traffic_download = ?,
         traffic_total = ?,
         traffic_expire = ?,
         updated_at = datetime('now')
       WHERE id = ?`,
    ).run(
      input.trafficUpload,
      input.trafficDownload,
      input.trafficTotal,
      input.trafficExpire,
      existingId.id,
    );
    return;
  }
  const id = insertRelaySubscriber(db, {
    relayPairId: input.relayPairId,
    displayName: input.displayName,
    token: input.token,
    linksB64Lines: input.linksB64Lines,
    xrayJson: input.xrayJson,
    singboxJson: input.singboxJson,
    clashJson: input.clashJson,
    disabled: 0,
  });
  db.query(
    `UPDATE relay_subscribers SET
       traffic_upload = ?,
       traffic_download = ?,
       traffic_total = ?,
       traffic_expire = ?
     WHERE id = ?`,
  ).run(
    input.trafficUpload,
    input.trafficDownload,
    input.trafficTotal,
    input.trafficExpire,
    id,
  );
}

export function insertRelaySubscriber(
  db: Database,
  input: {
    relayPairId: number;
    displayName: string;
    token: string;
    linksB64Lines: string;
    xrayJson: string;
    singboxJson: string;
    clashJson: string | null;
    amneziawgConfig?: string | null;
    disabled: number;
  },
): number {
  const encToken = encodeProtectedColumn(db, AAD.token, input.token)!;
  const tokenHash = hashTokenForLookup(db, input.token);
  const enc = encodeArtifactFields(db, {
    linksB64Lines: input.linksB64Lines,
    xrayJson: input.xrayJson,
    singboxJson: input.singboxJson,
    clashJson: input.clashJson,
    amneziawgConfig: input.amneziawgConfig,
  });
  const row = db
    .query<{ id: number }, [number, string, string, string, string, string, string, string | null, string | null, number]>(
      `INSERT INTO relay_subscribers
        (relay_pair_id, display_name, token, token_hash, links_b64_lines, xray_json, singbox_json, clash_json, amneziawg_config, disabled)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       RETURNING id`,
    )
    .get(
      input.relayPairId,
      input.displayName,
      encToken,
      tokenHash,
      enc.links,
      enc.xray,
      enc.singbox,
      enc.clash,
      enc.amnezia,
      input.disabled,
    );
  return row!.id;
}

export function updateRelaySubscriberToken(db: Database, subscriberId: number, token: string): void {
  const encToken = encodeProtectedColumn(db, AAD.token, token)!;
  const tokenHash = hashTokenForLookup(db, token);
  db.query(
    `UPDATE relay_subscribers SET token = ?, token_hash = ?, updated_at = datetime('now') WHERE id = ?`,
  ).run(encToken, tokenHash, subscriberId);
}

export function updateRelaySubscriberArtifacts(
  db: Database,
  subscriberId: number,
  artifacts: {
    linksB64Lines: string;
    xrayJson: string;
    singboxJson: string;
    clashJson: string | null;
    amneziawgConfig?: string | null;
  },
): void {
  const enc = encodeArtifactFields(db, artifacts);
  db.query(
    `UPDATE relay_subscribers SET links_b64_lines = ?, xray_json = ?, singbox_json = ?, clash_json = ?, amneziawg_config = COALESCE(?, amneziawg_config), updated_at = datetime('now') WHERE id = ?`,
  ).run(enc.links, enc.xray, enc.singbox, enc.clash, enc.amnezia, subscriberId);
}

export function updateRelaySubscriberArtifactsByPairAndToken(
  db: Database,
  relayPairId: number,
  token: string,
  artifacts: {
    linksB64Lines: string;
    xrayJson: string;
    singboxJson: string;
    clashJson: string | null;
  },
): void {
  const subId = findRelaySubscriberIdByPairAndToken(db, relayPairId, token);
  if (subId === null) return;
  updateRelaySubscriberArtifacts(db, subId, artifacts);
}

export function findRelaySubscriberIdByToken(db: Database, token: string): number | null {
  if (getFieldCodec(db)) {
    const hash = hashTokenForLookup(db, token);
    const row = db
      .query<{ id: number }, [string]>("SELECT id FROM relay_subscribers WHERE token_hash = ?")
      .get(hash);
    return row?.id ?? null;
  }
  const row = db
    .query<{ id: number }, [string]>("SELECT id FROM relay_subscribers WHERE token = ?")
    .get(token);
  return row?.id ?? null;
}

export function findRelaySubscriberIdByPairAndToken(
  db: Database,
  relayPairId: number,
  token: string,
): number | null {
  if (getFieldCodec(db)) {
    const hash = hashTokenForLookup(db, token);
    const row = db
      .query<{ id: number }, [number, string]>(
        "SELECT id FROM relay_subscribers WHERE relay_pair_id = ? AND token_hash = ?",
      )
      .get(relayPairId, hash);
    return row?.id ?? null;
  }
  const row = db
    .query<{ id: number }, [number, string]>(
      "SELECT id FROM relay_subscribers WHERE relay_pair_id = ? AND token = ?",
    )
    .get(relayPairId, token);
  return row?.id ?? null;
}

export function getRelaySubscriberTokenByPairId(
  db: Database,
  relayPairId: number,
): string | null {
  const row = db
    .query<{ token: string }, [number]>(
      "SELECT token FROM relay_subscribers WHERE relay_pair_id = ? LIMIT 1",
    )
    .get(relayPairId);
  if (!row) return null;
  return decodeRelaySubscriberToken(db, row.token);
}

export function listRelaySubscriberPlainRows(
  db: Database,
  relayPairId: number,
): RelaySubscriberPlain[] {
  const rows = db
    .query<RelaySubscriberStored, [number]>(
      `SELECT id, relay_pair_id, display_name, token, disabled, links_b64_lines, xray_json, singbox_json, clash_json, amneziawg_config,
              traffic_upload, traffic_download, traffic_total, traffic_expire
       FROM relay_subscribers WHERE relay_pair_id = ? ORDER BY id`,
    )
    .all(relayPairId);
  return rows.map((row) => mapRelaySubscriberRow(db, row));
}

export function listRelaySubscriberAdminRows(
  db: Database,
  relayPairId: number,
): {
  id: number;
  display_name: string;
  token: string;
  disabled: number;
  has_amneziawg: boolean;
  traffic_upload: number;
  traffic_download: number;
  traffic_total: number;
  traffic_expire: number;
}[] {
  const rows = db
    .query<
      {
        id: number;
        display_name: string;
        token: string;
        disabled: number;
        amneziawg_config: string | null;
        traffic_upload: number;
        traffic_download: number;
        traffic_total: number;
        traffic_expire: number;
      },
      [number]
    >(
      `SELECT id, display_name, token, disabled, amneziawg_config, traffic_upload, traffic_download, traffic_total, traffic_expire
       FROM relay_subscribers WHERE relay_pair_id = ? ORDER BY id`,
    )
    .all(relayPairId);
  return rows.map((r) => ({
    id: r.id,
    display_name: r.display_name,
    token: decodeRelaySubscriberToken(db, r.token),
    disabled: r.disabled,
    has_amneziawg: Boolean(r.amneziawg_config),
    traffic_upload: r.traffic_upload,
    traffic_download: r.traffic_download,
    traffic_total: r.traffic_total,
    traffic_expire: r.traffic_expire,
  }));
}

export function listRelaySubscriberSummaries(
  db: Database,
  relayPairId: number,
): { display_name: string; token: string; disabled: number }[] {
  const rows = db
    .query<{ display_name: string; token: string; disabled: number }, [number]>(
      `SELECT display_name, token, disabled FROM relay_subscribers WHERE relay_pair_id = ? ORDER BY id`,
    )
    .all(relayPairId);
  return rows.map((r) => ({
    display_name: r.display_name,
    token: decodeRelaySubscriberToken(db, r.token),
    disabled: r.disabled,
  }));
}

export function getRelaySubscriberDetailRowById(
  db: Database,
  subscriberId: number,
): RelaySubscriberDetailRow | null {
  const row = db
    .query<RelaySubscriberDetailStored, [number]>(
      `SELECT id, relay_pair_id, display_name, token, disabled, links_b64_lines, xray_json, singbox_json, clash_json, amneziawg_config,
              traffic_upload, traffic_download, traffic_total, traffic_expire
       FROM relay_subscribers WHERE id = ?`,
    )
    .get(subscriberId);
  if (!row) return null;
  return {
    ...mapRelaySubscriberRow(db, row),
    id: row.id,
    traffic_upload: row.traffic_upload,
    traffic_download: row.traffic_download,
    traffic_total: row.traffic_total,
    traffic_expire: row.traffic_expire,
  };
}

export function getRelaySubscriberRowById(
  db: Database,
  subscriberId: number,
): RelaySubscriberPlain | null {
  const row = db
    .query<RelaySubscriberStored, [number]>(
      `SELECT id, relay_pair_id, display_name, token, disabled, links_b64_lines, xray_json, singbox_json, clash_json, amneziawg_config
       FROM relay_subscribers WHERE id = ?`,
    )
    .get(subscriberId);
  if (!row) return null;
  return mapRelaySubscriberRow(db, row);
}

export function getRelaySubscriberRowByPairAndToken(
  db: Database,
  relayPairId: number,
  token: string,
): RelaySubscriberPlain | null {
  const id = findRelaySubscriberIdByPairAndToken(db, relayPairId, token);
  if (id === null) return null;
  return getRelaySubscriberRowById(db, id);
}

export type RelaySubscriberDetailRow = RelaySubscriberPlain & {
  id: number;
  traffic_upload: number;
  traffic_download: number;
  traffic_total: number;
  traffic_expire: number;
};

type RelaySubscriberDetailStored = RelaySubscriberStored & {
  traffic_upload: number;
  traffic_download: number;
  traffic_total: number;
  traffic_expire: number;
};

export function listRelaySubscriberDetailRows(
  db: Database,
  relayPairId: number,
): RelaySubscriberDetailRow[] {
  const rows = db
    .query<RelaySubscriberDetailStored, [number]>(
      `SELECT id, relay_pair_id, display_name, token, disabled, links_b64_lines, xray_json, singbox_json, clash_json, amneziawg_config,
              traffic_upload, traffic_download, traffic_total, traffic_expire
       FROM relay_subscribers WHERE relay_pair_id = ? ORDER BY id`,
    )
    .all(relayPairId);
  return rows.map((row) => ({
    ...mapRelaySubscriberRow(db, row),
    id: row.id,
    traffic_upload: row.traffic_upload,
    traffic_download: row.traffic_download,
    traffic_total: row.traffic_total,
    traffic_expire: row.traffic_expire,
  }));
}

export function listRelaySubscriberTokensForPair(db: Database, relayPairId: number): string[] {
  const rows = db
    .query<{ token: string }, [number]>("SELECT token FROM relay_subscribers WHERE relay_pair_id = ?")
    .all(relayPairId);
  return rows.map((r) => decodeRelaySubscriberToken(db, r.token));
}

export function listRelaySubscriberTrafficMeta(
  db: Database,
  relayPairId: number,
): {
  token: string;
  display_name: string;
  traffic_upload: number;
  traffic_download: number;
  traffic_total: number;
  traffic_expire: number;
}[] {
  const rows = db
    .query<
      {
        token: string;
        display_name: string;
        traffic_upload: number;
        traffic_download: number;
        traffic_total: number;
        traffic_expire: number;
      },
      [number]
    >(
      `SELECT token, display_name, traffic_upload, traffic_download, traffic_total, traffic_expire
       FROM relay_subscribers WHERE relay_pair_id = ?`,
    )
    .all(relayPairId);
  return rows.map((r) => ({
    ...r,
    token: decodeRelaySubscriberToken(db, r.token),
  }));
}

export function listRelaySubscriberIdsAndTokens(
  db: Database,
  relayPairId: number,
): { id: number; token: string; user_id: string | null }[] {
  const rows = db
    .query<{ id: number; token: string; user_id: string | null }, [number]>(
      `SELECT rs.id, rs.token, vuc.user_id
       FROM relay_subscribers rs
       LEFT JOIN vpn_user_chains vuc ON vuc.relay_subscriber_id = rs.id
       WHERE rs.relay_pair_id = ?`,
    )
    .all(relayPairId);
  return rows.map((r) => ({
    id: r.id,
    token: decodeRelaySubscriberToken(db, r.token),
    user_id: r.user_id,
  }));
}

export function updateRelaySubscriberAmneziawgConfig(
  db: Database,
  relayPairId: number,
  subscriberId: number,
  config: string | null,
): boolean {
  const enc =
    config !== null ? encodeProtectedColumn(db, AAD.amnezia, config) : null;
  const r = db
    .query(
      `UPDATE relay_subscribers SET amneziawg_config = ?, updated_at = datetime('now') WHERE id = ? AND relay_pair_id = ?`,
    )
    .run(enc, subscriberId, relayPairId);
  return r.changes > 0;
}

export type UserChainRelayArtifactSourceRow = {
  chain_id: number;
  chain_name: string;
  relay_subscriber_id: number | null;
  sub_token: string | null;
  sub_disabled: number | null;
  sub_links_b64: string | null;
  sub_traffic_upload: number | null;
  sub_traffic_download: number | null;
  sub_traffic_total: number | null;
  sub_traffic_expire: number | null;
  pair_id: number | null;
  pair_name: string | null;
  pair_config_json: string | null;
  pair_secrets_ciphertext: Uint8Array | null;
  pair_secrets_nonce: Uint8Array | null;
};

export function listUserChainRelayArtifactSources(
  db: Database,
  userId: string,
): UserChainRelayArtifactSourceRow[] {
  const rawRows = db
    .query<
      UserChainRelayArtifactSourceRow & { sub_links_b64_raw: string | null },
      [string]
    >(
      `SELECT
         vuc.chain_id,
         c.name AS chain_name,
         vuc.relay_subscriber_id,
         rs.token AS sub_token,
         rs.disabled AS sub_disabled,
         rs.links_b64_lines AS sub_links_b64_raw,
         rs.traffic_upload AS sub_traffic_upload,
         rs.traffic_download AS sub_traffic_download,
         rs.traffic_total AS sub_traffic_total,
         rs.traffic_expire AS sub_traffic_expire,
         rp.id AS pair_id,
         rp.name AS pair_name,
         rp.config_json AS pair_config_json,
         rp.secrets_ciphertext AS pair_secrets_ciphertext,
         rp.secrets_nonce AS pair_secrets_nonce
       FROM vpn_user_chains vuc
       JOIN chains c ON c.id = vuc.chain_id
       LEFT JOIN relay_subscribers rs ON rs.id = vuc.relay_subscriber_id
       LEFT JOIN relay_pairs rp ON rp.id = rs.relay_pair_id
       WHERE vuc.user_id = ?
       ORDER BY vuc.chain_id ASC`,
    )
    .all(userId);
  return rawRows.map((row) => {
    const { sub_links_b64_raw, ...rest } = row;
    return {
      ...rest,
      sub_links_b64: sub_links_b64_raw
        ? decodeProtectedColumn(db, AAD.links, sub_links_b64_raw)
        : null,
      sub_token: row.sub_token ? decodeRelaySubscriberToken(db, row.sub_token) : null,
    };
  });
}

export function upsertRelaySubscriberImportRow(
  db: Database,
  input: {
    relayPairId: number;
    displayName: string;
    token: string;
    linksB64Lines: string;
    xrayJson: string;
    singboxJson: string;
    clashJson: string | null;
    trafficUpload: number;
    trafficDownload: number;
    trafficTotal: number;
    trafficExpire: number;
  },
): void {
  const existingId = findRelaySubscriberIdByToken(db, input.token);
  if (existingId !== null) {
    const existingPair = db
      .query<{ relay_pair_id: number }, [number]>("SELECT relay_pair_id FROM relay_subscribers WHERE id = ?")
      .get(existingId);
    if (existingPair?.relay_pair_id === input.relayPairId) {
      updateRelaySubscriberArtifacts(db, existingId, {
        linksB64Lines: input.linksB64Lines,
        xrayJson: input.xrayJson,
        singboxJson: input.singboxJson,
        clashJson: input.clashJson,
      });
      db.query(
        `UPDATE relay_subscribers SET traffic_upload = ?, traffic_download = ?, traffic_total = ?, traffic_expire = ?, updated_at = datetime('now') WHERE id = ?`,
      ).run(
        input.trafficUpload,
        input.trafficDownload,
        input.trafficTotal,
        input.trafficExpire,
        existingId,
      );
    }
    return;
  }
  const subId = insertRelaySubscriber(db, {
    relayPairId: input.relayPairId,
    displayName: input.displayName,
    token: input.token,
    linksB64Lines: input.linksB64Lines,
    xrayJson: input.xrayJson,
    singboxJson: input.singboxJson,
    clashJson: input.clashJson,
    disabled: 0,
  });
  db.query(
    `UPDATE relay_subscribers SET traffic_upload = ?, traffic_download = ?, traffic_total = ?, traffic_expire = ?, updated_at = datetime('now') WHERE id = ?`,
  ).run(
    input.trafficUpload,
    input.trafficDownload,
    input.trafficTotal,
    input.trafficExpire,
    subId,
  );
}