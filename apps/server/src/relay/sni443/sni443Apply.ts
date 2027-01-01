import {
  SNI443_HTTPS_MANIFEST,
  SNI443_HTTPS_REALIP_MANIFEST,
  SNI443_NGINX_INCLUDE_MARKER,
  SNI443_STREAM_CONF,
  SNI443_STREAM_DIR,
} from "./constants";

function q(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

const HTTPS_RESTORE_PY = `import pathlib
import re
import sys

backend = int(sys.argv[1])
manifest = pathlib.Path(sys.argv[2])
listen_443 = re.compile(r"^(\\s*)listen\\s+(\\[::\\]:)?443\\s+ssl([^;]*);(.*)$")
listen_loop = re.compile(
    rf"^(\\s*)listen\\s+(\\[::1\\]|127\\.0\\.0\\.1):{backend}\\s+ssl([^;]*);(.*)$"
)

for raw in manifest.read_text().splitlines():
    if not raw.strip():
        continue
    file, orig = raw.split("\\t", 1)
    orig = orig.strip()
    path = pathlib.Path(file)
    if not path.is_file():
        continue
    m = listen_443.match(orig)
    if not m:
        continue
    indent, v6, rest, tail = m.group(1), m.group(2), m.group(3), m.group(4)
    host = "[::1]" if v6 else "127.0.0.1"
    proxy = " proxy_protocol" if "proxy_protocol" not in rest else ""
    loop = f"{indent}listen {host}:{backend} ssl{rest}{proxy};{tail}"
    text = path.read_text()
    if loop not in text:
        continue
    path.write_text(text.replace(loop, orig, 1))
`;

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
  const realipManifest = q(SNI443_HTTPS_REALIP_MANIFEST);
  const backup = q(`/root/vpn-manager-sni443-backup-${input.stamp}.tgz`);
  const includeMarker = SNI443_NGINX_INCLUDE_MARKER;
  const includeMarkerEsc = includeMarker.replace(/\//g, "\\/");

  const websiteBaselines = input.websiteSnisForVerify
    .map((sni) => {
      const sniQ = q(sni);
      return `code=$(curl -k -o /dev/null -s -w '%{http_code}' --max-time 8 --resolve ${sniQ}:443:127.0.0.1 "https://${sniQ}/" 2>/dev/null || echo "000")
BASELINE_WEBSITE="\${BASELINE_WEBSITE}${sni}=\${code}\\n"`;
    })
    .join("\n");

  const websitePostChecks =
    input.websiteSnisForVerify.length > 0
      ? input.websiteSnisForVerify
          .map((sni) => {
            const sniQ = q(sni);
            const sniRe = sni.replace(/\./g, "\\.");
            return `want=$(printf '%s' "$BASELINE_WEBSITE" | grep -E '^${sniRe}=' | head -1 | cut -d= -f2- || true)
got=$(curl -k -o /dev/null -s -w '%{http_code}' --max-time 8 --resolve ${sniQ}:443:127.0.0.1 "https://${sniQ}/" 2>/dev/null || echo "000")
if [ -n "$want" ] && [ "$want" != "$got" ]; then
  echo "verify failed: website ${sniQ} status $got expected $want" >&2
  exit 1
fi`;
          })
          .join("\n")
      : "true";

  const sniChecks = input.allocatedSnisForVerify
    .map((sni) => {
      const sniQ = q(sni);
      return `openssl s_client -connect 127.0.0.1:443 -servername ${sniQ} -brief </dev/null 2>/dev/null | grep -q '.' || { echo "verify failed: sni route ${sniQ}" >&2; exit 1; }`;
    })
    .join("\n");

  const disableBlock = input.disableFront
    ? `
if [ -f ${manifest} ]; then
  python3 - ${input.httpsBackendPort} ${manifest} <<'VPN_MANAGER_SNI443_HTTPS_RESTORE_PY'
${HTTPS_RESTORE_PY}
VPN_MANAGER_SNI443_HTTPS_RESTORE_PY
  if [ -f ${realipManifest} ]; then
    while IFS= read -r f; do
      [ -n "$f" ] || continue
      [ -f "$f" ] || continue
      sed -i '/^set_real_ip_from 127\\.0\\.0\\.1;$/d;/^set_real_ip_from ::1;$/d;/^real_ip_header proxy_protocol;$/d' "$f"
    done < ${realipManifest}
    rm -f ${realipManifest}
  fi
  rm -f ${streamConf}
  sed -i '\\#${includeMarkerEsc}#d' /etc/nginx/nginx.conf
  rm -f ${manifest}
fi
`
    : "";

  const firstEnableBlock = input.firstEnable
    ? `
if [ ! -f ${manifest} ]; then
  : > ${realipManifest}
  for f in /etc/nginx/conf.d/*.conf /etc/nginx/sites-enabled/*; do
    [ -f "$f" ] || continue
    grep -qE 'listen[[:space:]].*443[[:space:]].*ssl' "$f" || continue
    grep -q "127.0.0.1:${input.httpsBackendPort}" "$f" && continue
    while IFS= read -r ln; do
      printf '%s\\t%s\\n' "$f" "$ln" >> ${manifest}
    done < <(grep -E 'listen[[:space:]]+((\\[::\\]:443)|443)[[:space:]].*ssl' "$f" || true)
    sed -i 's/listen \\[::\\]:443 ssl/listen [::1]:${input.httpsBackendPort} ssl proxy_protocol/g' "$f"
    sed -i 's/listen 443 ssl/listen 127.0.0.1:${input.httpsBackendPort} ssl proxy_protocol/g' "$f"
    if ! grep -q real_ip_header "$f"; then
      sed -i '1i set_real_ip_from 127.0.0.1;\\nset_real_ip_from ::1;\\nreal_ip_header proxy_protocol;' "$f"
      echo "$f" >> ${realipManifest}
    fi
  done
fi
`
    : "";

  const baselineBlock =
    input.websiteSnisForVerify.length > 0 && !input.disableFront
      ? `
BASELINE_WEBSITE=""
${websiteBaselines}
`
      : `BASELINE_WEBSITE=""`;

  const postReloadVerify =
    !input.disableFront && (input.websiteSnisForVerify.length > 0 || input.allocatedSnisForVerify.length > 0)
      ? `
${websitePostChecks}
${sniChecks}
`
      : "";

  return `set -euo pipefail
STREAM_DIR=${streamDir}
STREAM_CONF=${streamConf}
MANIFEST=${manifest}
REALIP_MANIFEST=${realipManifest}
BACKUP_TAR=${backup}
mkdir -p "$STREAM_DIR"
tar -czf "$BACKUP_TAR" -C / etc/nginx
restore_backup() {
  tar -xzf "$BACKUP_TAR" -C /
  if command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet nginx 2>/dev/null; then
    systemctl reload nginx 2>/dev/null || true
  else
    nginx -s reload 2>/dev/null || true
  fi
}
on_apply_err() {
  echo "sni443 host apply failed (line \$LINENO): \${BASH_COMMAND}" >&2
  restore_backup
}
trap on_apply_err ERR
stream_mod=""
for p in /usr/lib/nginx/modules/ngx_stream_module.so /usr/lib64/nginx/modules/ngx_stream_module.so; do
  if [ -f "$p" ]; then stream_mod="$p"; break; fi
done
if [ -z "$stream_mod" ]; then
  DEBIAN_FRONTEND=noninteractive apt-get install -y libnginx-mod-stream
  for p in /usr/lib/nginx/modules/ngx_stream_module.so /usr/lib64/nginx/modules/ngx_stream_module.so; do
    if [ -f "$p" ]; then stream_mod="$p"; break; fi
  done
fi
if [ -n "$stream_mod" ] && ! grep -rq stream /etc/nginx/modules-enabled 2>/dev/null && ! grep -Fq "$stream_mod" /etc/nginx/nginx.conf 2>/dev/null; then
  sed -i "1iload_module $stream_mod;" /etc/nginx/nginx.conf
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
if ! nginx -t 2> /tmp/vpn-manager-sni443-nginx-t.err; then
  restore_backup
  trap - ERR
  cat /tmp/vpn-manager-sni443-nginx-t.err >&2 || true
  echo "nginx -t failed during sni443 reconcile" >&2
  exit 1
fi
${baselineBlock}
if command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet nginx 2>/dev/null; then
  systemctl reload nginx 2>/dev/null || nginx -s reload
else
  nginx -s reload
fi
if [ "${input.disableFront ? "1" : "0"}" = "0" ]; then
  nginx -T 2>/dev/null | grep -q stream || { echo "stream module not loaded" >&2; exit 1; }
fi
${postReloadVerify}
trap - ERR
rm -f "$BACKUP_TAR"
`;
}