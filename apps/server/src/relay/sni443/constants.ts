export const SNI443_STREAM_DIR = "/etc/nginx/vpn-manager-sni443";
export const SNI443_STREAM_CONF = `${SNI443_STREAM_DIR}/stream.conf`;
export const SNI443_HTTPS_MANIFEST = `${SNI443_STREAM_DIR}/https-move.manifest`;
export const SNI443_HTTPS_REALIP_MANIFEST = `${SNI443_STREAM_DIR}/https-realip.manifest`;
export const SNI443_HTTPS_SHA256_MANIFEST = `${SNI443_STREAM_DIR}/https-migrate-sha256.manifest`;
export const SNI443_LOGROTATE_CONF = "/etc/logrotate.d/vpn-manager-sni443";
export const SNI443_NGINX_INCLUDE_MARKER = "vpn-manager-sni443/stream.conf";
export const SNI443_DEFAULT_HTTPS_BACKEND_PORT = 10_443;
/** Loopback port for a stream hop that adds PROXY protocol toward {@link SNI443_DEFAULT_HTTPS_BACKEND_PORT}. */
export const SNI443_HTTPS_PROXY_HOP_PORT = 19_043;
/** Stream access log outside /var/log/nginx/*.log so Debian nginx logrotate does not duplicate us. */
export const SNI443_LOG_PATH = "/var/log/vpn-manager-sni443.log";
/** @deprecated Legacy path duplicated Debian nginx logrotate; removed on apply. */
export const SNI443_LEGACY_NGINX_LOG_PATH = "/var/log/nginx/vpn-manager-sni443.log";

export function renderSni443LogrotateConf(): string {
  return `${SNI443_LOG_PATH} {
  daily
  rotate 3
  missingok
  notifempty
  compress
  delaycompress
  create 640 www-data adm
}
`;
}

/** Curated pool domains (generic CDNs); overridable via app_settings key `sni443.pool`. */
export const DEFAULT_SNI443_POOL = [
  "yahoo.com",
  "de.mirror.debcached.net",
  "www.samsung.com",
  "www.microsoft.com",
  "dl.google.com",
  "www.nvidia.com",
  "www.asus.com",
] as const;

/** Pool-backed protocols in deterministic allocation order (xreality before yahoo). */
export const SNI443_POOL_PROTOCOL_ORDER = ["xreality", "yahoo", "vision"] as const;

export type Sni443PoolProtocol = (typeof SNI443_POOL_PROTOCOL_ORDER)[number];

export const SNI443_ALL_TCP_PROTOCOLS = ["vision", "yahoo", "xreality", "selfsteal"] as const;

export type Sni443TcpProtocol = (typeof SNI443_ALL_TCP_PROTOCOLS)[number];