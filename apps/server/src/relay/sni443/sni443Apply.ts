import {
  SNI443_HTTPS_MANIFEST,
  SNI443_HTTPS_REALIP_MANIFEST,
  SNI443_LOG_PATH,
  SNI443_NGINX_INCLUDE_MARKER,
  SNI443_STREAM_CONF,
  SNI443_STREAM_DIR,
} from "./constants";

function q(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

const HTTPS_MIGRATE_RESTORE_PY = `import glob
import hashlib
import pathlib
import re
import sys

backend = int(sys.argv[1])
mode = sys.argv[2]
manifest_path = pathlib.Path(sys.argv[3])
realip_manifest = pathlib.Path(sys.argv[4])
ORIG_SNAPSHOT_DIR = "https-orig-snapshots"
LISTEN_443 = re.compile(r"^(\\s*)listen\\s+(\\[::\\]:)?443\\s+ssl(.*);(.*)$")

def orig_backup_path(store: pathlib.Path, conf: pathlib.Path) -> pathlib.Path:
    digest = hashlib.sha256(str(conf).encode()).hexdigest()[:16]
    return store / f"orig-{digest}.conf"

def loopback_line(orig_line: str) -> str | None:
    m = LISTEN_443.match(orig_line.strip())
    if not m:
        return None
    indent, v6, rest, tail = m.group(1), m.group(2), m.group(3), m.group(4)
    host = "[::1]" if v6 else "127.0.0.1"
    rest = rest or ""
    if "proxy_protocol" not in rest:
        rest = f"{rest} proxy_protocol"
    return f"{indent}listen {host}:{backend} ssl{rest};{tail}"

if mode == "migrate":
    manifest_path.parent.mkdir(parents=True, exist_ok=True)
    if not manifest_path.exists():
        manifest_path.write_text("")
    realip_manifest.parent.mkdir(parents=True, exist_ok=True)
    if not realip_manifest.exists():
        realip_manifest.write_text("")
    for pattern in ("/etc/nginx/conf.d/*.conf", "/etc/nginx/sites-enabled/*"):
        for f in glob.glob(pattern):
            path = pathlib.Path(f)
            if not path.is_file():
                continue
            lines = path.read_text().splitlines()
            changed = False
            out = []
            for line in lines:
                m = LISTEN_443.match(line)
                if not m:
                    out.append(line)
                    continue
                if f"127.0.0.1:{backend}" in line or f"[::1]:{backend}" in line:
                    out.append(line)
                    continue
                orig = line.strip()
                migrated = loopback_line(line)
                if not migrated:
                    out.append(line)
                    continue
                with manifest_path.open("a") as mf:
                    mf.write(f"{path}\\t{orig}\\n")
                out.append(migrated)
                changed = True
            if not changed:
                continue
            store = manifest_path.parent / ORIG_SNAPSHOT_DIR
            store.mkdir(parents=True, exist_ok=True)
            bak = orig_backup_path(store, path)
            if not bak.exists():
                bak.write_bytes(path.read_bytes())
            body = "\\n".join(out)
            if "real_ip_header" not in body:
                realip_block = (
                    "    set_real_ip_from 127.0.0.1;\\n"
                    "    set_real_ip_from ::1;\\n"
                    "    real_ip_header proxy_protocol;\\n"
                )
                if re.search(r"^\\s*server\\s*\\{", body, re.M):
                    body = re.sub(
                        r"(^\\s*server\\s*\\{)\\s*\\n",
                        r"\\1\\n" + realip_block,
                        body,
                        count=1,
                        flags=re.M,
                    )
                else:
                    body = (
                        "set_real_ip_from 127.0.0.1;\\n"
                        "set_real_ip_from ::1;\\n"
                        "real_ip_header proxy_protocol;\\n" + body
                    )
                with realip_manifest.open("a") as rf:
                    rf.write(f"{path}\\n")
            path.write_text(body + ("\\n" if body and not body.endswith("\\n") else ""))
elif mode == "restore":
    if not manifest_path.is_file():
        sys.exit(0)
    store = manifest_path.parent / ORIG_SNAPSHOT_DIR
    touched: set[pathlib.Path] = set()
    for raw in manifest_path.read_text().splitlines():
        if not raw.strip():
            continue
        file, orig = raw.split("\\t", 1)
        path = pathlib.Path(file.strip())
        touched.add(path)
    for path in touched:
        bak = orig_backup_path(store, path)
        if bak.is_file():
            path.write_bytes(bak.read_bytes())
            bak.unlink(missing_ok=True)
            continue
        if not path.is_file():
            continue
        for raw in manifest_path.read_text().splitlines():
            if not raw.strip():
                continue
            file, orig = raw.split("\\t", 1)
            if pathlib.Path(file.strip()) != path:
                continue
            orig = orig.strip()
            migrated = loopback_line(orig)
            if not migrated:
                continue
            text = path.read_text()
            if migrated in text:
                path.write_text(text.replace(migrated, orig, 1))
`;

export function renderSni443HostApplyScript(input: {
  streamConf: string;
  httpsBackendPort: number;
  firstEnable: boolean;
  disableFront: boolean;
  websiteSnisForVerify: string[];
  allocatedSnisForVerify: string[];
  localBackendPortsForVerify?: number[];
  stamp: string;
}): string {
  const localBackendPorts = input.localBackendPortsForVerify ?? [];
  const streamDir = q(SNI443_STREAM_DIR);
  const streamConf = q(SNI443_STREAM_CONF);
  const manifest = q(SNI443_HTTPS_MANIFEST);
  const realipManifest = q(SNI443_HTTPS_REALIP_MANIFEST);
  const streamLog = q(SNI443_LOG_PATH);
  const backup = q(`/root/vpn-manager-sni443-backup-${input.stamp}.tgz`);
  const includeMarker = SNI443_NGINX_INCLUDE_MARKER;
  const includeMarkerEsc = includeMarker.replace(/\//g, "\\/");

  const websiteBaselines = input.websiteSnisForVerify
    .map((sni) => {
      const sniQ = q(sni);
      return `code=$(curl -k -o /dev/null -s -w '%{http_code}' --max-time 8 --resolve ${sniQ}:443:127.0.0.1 "https://${sniQ}/" 2>/dev/null || echo "000")
BASELINE_WEBSITE="\${BASELINE_WEBSITE}${sni}=\${code}
"`;
    })
    .join("\n");

  const websitePostChecks =
    input.websiteSnisForVerify.length > 0
      ? input.websiteSnisForVerify
          .map((sni) => {
            const sniQ = q(sni);
            const sniRe = sni.replace(/\./g, "\\.");
            return `want=$(printf '%s' "$BASELINE_WEBSITE" | grep -E '^${sniRe}=' | head -1 | cut -d= -f2- | tr -d '\\r\\n' || true)
got=$(curl -k -o /dev/null -s -w '%{http_code}' --max-time 8 --resolve ${sniQ}:443:127.0.0.1 "https://${sniQ}/" 2>/dev/null || echo "000")
if [ -n "$want" ] && [ "$want" != "$got" ]; then
  verify_fail "verify failed: website ${sniQ} status $got expected $want"
fi`;
          })
          .join("\n")
      : "true";

  const sniRouteChecks = input.allocatedSnisForVerify
    .map((sni) => {
      const sniQ = q(sni);
      const sniLog = sni.replace(/'/g, "'\\''");
      return `curl -k -o /dev/null -s --max-time 8 --resolve ${sniQ}:443:127.0.0.1 "https://${sniQ}/" 2>/dev/null || true
sni_log_found=0
for _sni443_log_try in 1 2 3 4 5 6 7 8 9 10; do
  if tail -n 160 ${streamLog} 2>/dev/null | grep -Fq "${sniLog}"; then
    sni_log_found=1
    break
  fi
  sleep 0.2
done
if [ -f ${streamLog} ] && [ "$sni_log_found" != "1" ]; then
  verify_fail "verify failed: stream log missing sni ${sniQ}"
fi`;
    })
    .join("\n");

  const backendTlsSni =
    input.websiteSnisForVerify[0] != null ? q(input.websiteSnisForVerify[0]) : "localhost";
  const localBackendChecks = localBackendPorts
    .map((port) => {
      return `openssl s_client -connect 127.0.0.1:${port} -servername ${backendTlsSni} -tls1_2 </dev/null 2>&1 | grep -qE 'CONNECTED|Cipher|alert' || verify_fail "verify failed: local backend port ${port} TLS"`;
    })
    .join("\n");

  const disableBlock = input.disableFront
    ? `
rm -f ${streamConf}
sed -i '\\#${includeMarkerEsc}#d' /etc/nginx/nginx.conf
if [ -f ${manifest} ]; then
  python3 - ${input.httpsBackendPort} restore ${manifest} ${realipManifest} <<'VPN_MANAGER_SNI443_HTTPS_PY'
${HTTPS_MIGRATE_RESTORE_PY}
VPN_MANAGER_SNI443_HTTPS_PY
  if [ -f ${realipManifest} ]; then
    while IFS= read -r f; do
      [ -n "$f" ] || continue
      [ -f "$f" ] || continue
      sed -i '/^set_real_ip_from 127\\.0\\.0\\.1;$/d;/^set_real_ip_from ::1;$/d;/^real_ip_header proxy_protocol;$/d;/^[[:space:]]*set_real_ip_from 127\\.0\\.0\\.1;$/d;/^[[:space:]]*set_real_ip_from ::1;$/d;/^[[:space:]]*real_ip_header proxy_protocol;$/d' "$f"
    done < ${realipManifest}
    rm -f ${realipManifest}
  fi
  rm -rf "$(dirname ${manifest})/https-orig-snapshots"
  rm -f ${manifest}
fi
`
    : "";

  const firstEnableBlock = input.firstEnable
    ? `
if [ ! -f ${manifest} ]; then
  python3 - ${input.httpsBackendPort} migrate ${manifest} ${realipManifest} <<'VPN_MANAGER_SNI443_HTTPS_PY'
${HTTPS_MIGRATE_RESTORE_PY}
VPN_MANAGER_SNI443_HTTPS_PY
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
    !input.disableFront &&
    (input.websiteSnisForVerify.length > 0 ||
      input.allocatedSnisForVerify.length > 0 ||
      localBackendPorts.length > 0)
      ? `
${sniRouteChecks}
${localBackendChecks}
${websitePostChecks}
`
      : "";

  const port443Check =
    !input.disableFront
      ? `
if ! ss -ltnp 2>/dev/null | grep -E ':443[[:space:]]' | grep -qi nginx; then
  verify_fail "port 443 not held by nginx after reload (ss -ltnp)"
fi
if ! nginx -T 2>/dev/null | grep -qE 'listen[[:space:]]+443[[:space:];]'; then
  verify_fail "nginx stream listener on 443 missing after reload (nginx -T)"
fi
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
verify_fail() {
  echo "$*" >&2
  restore_backup
  trap - ERR
  exit 1
}
on_apply_err() {
  echo "sni443 host apply failed (line $LINENO): \${BASH_COMMAND}" >&2
  restore_backup
}
trap on_apply_err ERR
if ! grep -rq ngx_stream_module /etc/nginx/modules-enabled /etc/nginx/nginx.conf 2>/dev/null; then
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
if ! nginx -t 2> /tmp/vpn-manager-sni443-nginx-t.err; then
  verify_fail "$(cat /tmp/vpn-manager-sni443-nginx-t.err 2>/dev/null || echo nginx -t failed during sni443 reconcile)"
fi
if [ "${input.disableFront ? "1" : "0"}" = "0" ]; then
  mkdir -p "$(dirname ${streamLog})"
  touch ${streamLog} 2>/dev/null || true
fi
${baselineBlock}
if command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet nginx 2>/dev/null; then
  systemctl reload nginx 2>/dev/null || nginx -s reload
else
  nginx -s reload
fi
if [ "${input.disableFront ? "1" : "0"}" = "0" ]; then
  nginx -T 2>/dev/null | grep -q stream || verify_fail "stream module not loaded after reload"
fi
${port443Check}
${postReloadVerify}
trap - ERR
rm -f "$BACKUP_TAR"
`;
}