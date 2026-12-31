import {
  SNI443_HTTPS_MANIFEST,
  SNI443_NGINX_INCLUDE_MARKER,
  SNI443_STREAM_CONF,
  SNI443_STREAM_DIR,
} from "./constants";

function q(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function renderSni443HostApplyScript(input: {
  streamConf: string;
  httpsBackendPort: number;
  firstEnable: boolean;
  disableFront: boolean;
  websiteSnisForVerify: string[];
  allocatedSnisForVerify: string[];
  stamp: string;
}): string {
  const streamDir = q(SNI443_STREAM_DIR);
  const streamConf = q(SNI443_STREAM_CONF);
  const manifest = q(SNI443_HTTPS_MANIFEST);
  const backup = q(`/root/vpn-manager-sni443-backup-${input.stamp}.tgz`);
  const includeMarker = SNI443_NGINX_INCLUDE_MARKER;
  const websiteChecks = input.websiteSnisForVerify
    .map((sni) => {
      const sniQ = q(sni);
      return `curl -fsS -o /dev/null -w "%{http_code}" --resolve ${sniQ}:443:127.0.0.1 https://${sniQ}/ 2>/dev/null | grep -qE '^[0-9]+$' || { echo "verify failed: website ${sniQ}" >&2; exit 1; }`;
    })
    .join("\n");
  const sniChecks = input.allocatedSnisForVerify
    .map((sni) => {
      const sniQ = q(sni);
      return `openssl s_client -connect 127.0.0.1:443 -servername ${sniQ} -brief </dev/null 2>/dev/null | grep -q '.' || { echo "verify failed: sni route ${sniQ}" >&2; exit 1; }`;
    })
    .join("\n");

  const disableBlock = input.disableFront
    ? `
if [ -f ${manifest} ]; then
  while IFS= read -r line; do
    file="\${line%%$'\\t'*}"
    orig="\${line#*$'\\t'}"
    [ -n "$file" ] || continue
    [ -f "$file" ] || continue
    sed -i "s|listen 127.0.0.1:${input.httpsBackendPort} ssl|listen 443 ssl|g" "$file"
    sed -i "s|listen \\[::1\\]:${input.httpsBackendPort} ssl|listen [::]:443 ssl|g" "$file"
    sed -i 's/ proxy_protocol//g' "$file"
  done < ${manifest}
  rm -f ${streamConf}
  sed -i '/${includeMarker}/d' /etc/nginx/nginx.conf
  rm -f ${manifest}
fi
`
    : "";

  const firstEnableBlock = input.firstEnable
    ? `
if [ ! -f ${manifest} ]; then
  for f in /etc/nginx/conf.d/*.conf /etc/nginx/sites-enabled/*; do
    [ -f "$f" ] || continue
    grep -q 'listen .*443 .*ssl' "$f" || continue
    grep -q '127.0.0.1:${input.httpsBackendPort}' "$f" && continue
    sed -i 's/listen \\[::\\]:443 ssl/listen [::1]:${input.httpsBackendPort} ssl proxy_protocol/g' "$f"
    sed -i 's/listen 443 ssl/listen 127.0.0.1:${input.httpsBackendPort} ssl proxy_protocol/g' "$f"
    grep 'listen .*${input.httpsBackendPort}.*ssl' "$f" | while read -r ln; do
      printf '%s\\t%s\\n' "$f" "$ln" >> ${manifest}
    done
    if ! grep -q real_ip_header "$f"; then
      sed -i '1i set_real_ip_from 127.0.0.1;\\nset_real_ip_from ::1;\\nreal_ip_header proxy_protocol;' "$f"
    fi
  done
fi
`
    : "";

  return `set -euo pipefail
STREAM_DIR=${streamDir}
STREAM_CONF=${streamConf}
MANIFEST=${manifest}
BACKUP_TAR=${backup}
mkdir -p "$STREAM_DIR"
tar -czf "$BACKUP_TAR" -C / etc/nginx
restore_backup() {
  tar -xzf "$BACKUP_TAR" -C /
}
trap restore_backup ERR
if ! ls /usr/lib/nginx/modules/ngx_stream_module.so >/dev/null 2>&1; then
  DEBIAN_FRONTEND=noninteractive apt-get install -y libnginx-mod-stream
fi
if ! grep -q ${q(includeMarker)} /etc/nginx/nginx.conf; then
  echo "include ${includeMarker};" >> /etc/nginx/nginx.conf
fi
${firstEnableBlock}
${disableBlock}
if [ "${input.disableFront ? "1" : "0"}" = "0" ]; then
  tmp=$(mktemp)
  cat > "$tmp" <<'VPN_MANAGER_SNI443_STREAM_EOF'
${input.streamConf}
VPN_MANAGER_SNI443_STREAM_EOF
  mv -f "$tmp" "$STREAM_CONF"
fi
if ! nginx -t >/dev/null 2>&1; then
  restore_backup
  trap - ERR
  nginx -t 2>&1 || true
  echo "nginx -t failed during sni443 reconcile" >&2
  exit 1
fi
if [ "${input.disableFront ? "1" : "0"}" = "0" ]; then
  nginx -T 2>/dev/null | grep -q stream || { echo "stream module not loaded" >&2; exit 1; }
fi
if command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet nginx 2>/dev/null; then
  systemctl reload nginx
else
  nginx -s reload
fi
trap - ERR
${websiteChecks}
${sniChecks}
rm -f "$BACKUP_TAR"
`;
}