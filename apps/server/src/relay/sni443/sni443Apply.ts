import {
  SNI443_HTTPS_MANIFEST,
  SNI443_HTTPS_REALIP_MANIFEST,
  SNI443_HTTPS_SHA256_MANIFEST,
  SNI443_LOGROTATE_CONF,
  SNI443_LOG_PATH,
  SNI443_NGINX_INCLUDE_MARKER,
  SNI443_STREAM_CONF,
  SNI443_STREAM_DIR,
} from "./constants";

export type Sni443RouteVerify = { sni: string; upstreamName: string };

function q(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function bashSniVar(index: number): string {
  return `SNI443_VERIFY_${index}`;
}

function declareSniVars(snis: string[]): string {
  return snis
    .map((sni, i) => {
      const v = bashSniVar(i);
      return `${v}=${q(sni)}`;
    })
    .join("\n");
}

function curlHttpsCode(sniVar: string): string {
  return `code=$(curl -k -o /dev/null -s -w '%{http_code}' --max-time 8 --resolve "\${${sniVar}}:443:127.0.0.1" "https://\${${sniVar}}/" 2>/dev/null || echo "000")
if [ -z "$code" ] || [ "$code" = "000" ]; then
  verify_fail "verify failed: HTTPS probe for \${${sniVar}} failed (curl error or no response)"
fi`;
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
sha_manifest = pathlib.Path(sys.argv[5]) if len(sys.argv) > 5 else None
ORIG_SNAPSHOT_DIR = "https-orig-snapshots"
LISTEN_443 = re.compile(r"^(\\s*)listen\\s+(\\[::\\]:)?443\\s+ssl(.*);(.*)$")
REAL_IP_LINES = (
    "set_real_ip_from 127.0.0.1;",
    "set_real_ip_from ::1;",
    "real_ip_header proxy_protocol;",
)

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

def file_sha256(path: pathlib.Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()

def read_sha_map() -> dict[pathlib.Path, str]:
    out: dict[pathlib.Path, str] = {}
    if not sha_manifest or not sha_manifest.is_file():
        return out
    for raw in sha_manifest.read_text().splitlines():
        if not raw.strip() or "\\t" not in raw:
            continue
        file, digest = raw.split("\\t", 1)
        out[pathlib.Path(file.strip())] = digest.strip()
    return out

def strip_real_ip(text: str) -> str:
    lines = []
    for line in text.splitlines():
        stripped = line.strip()
        if stripped in REAL_IP_LINES:
            continue
        if stripped.startswith("set_real_ip_from ") and stripped.endswith(";"):
            continue
        if stripped == "real_ip_header proxy_protocol;":
            continue
        lines.append(line)
    body = "\\n".join(lines)
    return body + ("\\n" if body and not body.endswith("\\n") else "")

def partial_restore_file(path: pathlib.Path, manifest_path: pathlib.Path, realip_paths: set[pathlib.Path]) -> None:
    if not path.is_file():
        return
    text = path.read_text()
    for raw in manifest_path.read_text().splitlines():
        if not raw.strip():
            continue
        file, orig = raw.split("\\t", 1)
        if pathlib.Path(file.strip()) != path:
            continue
        migrated = loopback_line(orig.strip())
        if migrated and migrated in text:
            text = text.replace(migrated, orig.strip(), 1)
    if path in realip_paths:
        text = strip_real_ip(text)
    path.write_text(text + ("\\n" if text and not text.endswith("\\n") else ""))

def needs_public_migrate(path: pathlib.Path) -> bool:
    if not path.is_file():
        return False
    for line in path.read_text().splitlines():
        m = LISTEN_443.match(line)
        if not m:
            continue
        if f"127.0.0.1:{backend}" in line or f"[::1]:{backend}" in line:
            continue
        return True
    return False

if mode == "migrate":
    manifest_path.parent.mkdir(parents=True, exist_ok=True)
    if not manifest_path.exists():
        manifest_path.write_text("")
    realip_manifest.parent.mkdir(parents=True, exist_ok=True)
    if not realip_manifest.exists():
        realip_manifest.write_text("")
    if sha_manifest:
        sha_manifest.parent.mkdir(parents=True, exist_ok=True)
        if not sha_manifest.exists():
            sha_manifest.write_text("")
    for pattern in ("/etc/nginx/conf.d/*.conf", "/etc/nginx/sites-enabled/*"):
        for f in glob.glob(pattern):
            path = pathlib.Path(f)
            if not path.is_file() or not needs_public_migrate(path):
                continue
            pre_hash = file_sha256(path)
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
            if sha_manifest:
                with sha_manifest.open("a") as sf:
                    sf.write(f"{path}\\t{pre_hash}\\n")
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
    sha_map = read_sha_map()
    realip_paths: set[pathlib.Path] = set()
    if realip_manifest.is_file():
        for raw in realip_manifest.read_text().splitlines():
            if raw.strip():
                realip_paths.add(pathlib.Path(raw.strip()))
    touched: set[pathlib.Path] = set()
    for raw in manifest_path.read_text().splitlines():
        if not raw.strip():
            continue
        file, _orig = raw.split("\\t", 1)
        touched.add(pathlib.Path(file.strip()))
    for path in touched:
        if not path.is_file():
            continue
        current = file_sha256(path)
        expected = sha_map.get(path)
        bak = orig_backup_path(store, path)
        if expected and current == expected and bak.is_file():
            path.write_bytes(bak.read_bytes())
            bak.unlink(missing_ok=True)
            continue
        partial_restore_file(path, manifest_path, realip_paths)
elif mode == "needs_migrate":
    found = False
    for pattern in ("/etc/nginx/conf.d/*.conf", "/etc/nginx/sites-enabled/*"):
        for f in glob.glob(pattern):
            if needs_public_migrate(pathlib.Path(f)):
                found = True
                break
        if found:
            break
    sys.exit(0 if found else 1)
`;

function websiteBaselineBlock(snis: string[]): string {
  if (snis.length === 0) return `BASELINE_WEBSITE=""`;
  const indexes = snis.map((_, i) => i);
  return `${declareSniVars(snis)}
BASELINE_WEBSITE=""
${indexes
  .map((i) => {
    const v = bashSniVar(i);
    return `${curlHttpsCode(v)}
BASELINE_WEBSITE="\${BASELINE_WEBSITE}${snis[i]}=\${code}
"`;
  })
  .join("\n")}`;
}

function websitePostChecks(snis: string[]): string {
  if (snis.length === 0) return "true";
  return snis
    .map((sni, i) => {
      const v = bashSniVar(i);
      const sniRe = sni.replace(/\./g, "\\.");
      return `want=$(printf '%s' "$BASELINE_WEBSITE" | grep -E '^${sniRe}=' | head -1 | cut -d= -f2- | tr -d '\\r\\n' || true)
if [ -z "$want" ] || [ "$want" = "000" ]; then
  verify_fail "verify failed: missing baseline for ${sni}"
fi
${curlHttpsCode(v)}
got="$code"
if [ "$want" != "$got" ]; then
  verify_fail "verify failed: website ${sni} status $got expected $want"
fi`;
    })
    .join("\n");
}

function routeLogChecks(routes: Sni443RouteVerify[], streamLog: string): string {
  if (routes.length === 0) return "true";
  const sniDecl = routes.map((r, i) => `${bashSniVar(1000 + i)}=${q(r.sni)}`).join("\n");
  const blocks = routes.map((r, i) => {
    const v = bashSniVar(1000 + i);
    const offVar = `SNI443_ROUTE_LOG_OFF_${i}`;
    const okVar = `SNI443_ROUTE_OK_${i}`;
    const sniPat = r.sni.replace(/'/g, "'\\''");
    const upstreamPat = r.upstreamName.replace(/'/g, "'\\''");
    return `${offVar}=$(wc -c < ${streamLog} 2>/dev/null | tr -d ' ' || echo 0)
${curlHttpsCode(v)}
${okVar}=0
for _sni443_route_try in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
  while IFS= read -r _sni443_line; do
    case "$_sni443_line" in
      *"sni=${sniPat}"*"backend=${upstreamPat}"*)
        if echo "$_sni443_line" | grep -qE 'status=502|status=000'; then
          continue
        fi
        if echo "$_sni443_line" | grep -Eq 'bytes=0/|bytes=0(;|$)'; then
          continue
        fi
        ${okVar}=1
        break 2
        ;;
    esac
  done < <(tail -c +$(($${offVar} + 1)) ${streamLog} 2>/dev/null || true)
  sleep 0.2
done
if [ "$${okVar}" != "1" ]; then
  verify_fail "verify failed: stream log missing route ${q(r.sni)} backend=${r.upstreamName}"
fi`;
  });
  return `${sniDecl}
${blocks.join("\n")}`;
}

function streamOwnershipProbeCheck(streamLog: string, probeSni: string): string {
  const v = "SNI443_STREAM_OWNERSHIP_PROBE";
  const sniPat = probeSni.replace(/'/g, "'\\''");
  const hostPat = probeSni.replace(/'/g, "'\\''");
  return `${v}=${q(probeSni)}
SNI443_STREAM_PROBE_OFF=$(wc -c < ${streamLog} 2>/dev/null | tr -d ' ' || echo 0)
openssl s_client -connect 127.0.0.1:443 -servername "\${${v}}" -brief </dev/null 2>/dev/null || true
curl -k -o /dev/null -s --max-time 8 --resolve "\${${v}}:443:127.0.0.1" "https://\${${v}}/" 2>/dev/null || true
sleep 1
SNI443_STREAM_PROBE_OK=0
for _sni443_stream_probe_try in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
  _sni443_probe_tail=$(tail -c +$((SNI443_STREAM_PROBE_OFF + 1)) ${streamLog} 2>/dev/null || true)
  if printf '%s' "$_sni443_probe_tail" | grep -Fq "sni=${sniPat}"; then
    SNI443_STREAM_PROBE_OK=1
    break
  fi
  if printf '%s' "$_sni443_probe_tail" | grep -Fq "${hostPat}"; then
    SNI443_STREAM_PROBE_OK=1
    break
  fi
  sleep 0.3
done
if [ "$SNI443_STREAM_PROBE_OK" != "1" ]; then
  verify_fail "verify failed: stream front did not receive unknown SNI on :443"
fi`;
}

export function renderSni443HostApplyScript(input: {
  streamConf: string;
  httpsBackendPort: number;
  firstEnable?: boolean;
  disableFront: boolean;
  websiteSnisForVerify: string[];
  routesForVerify: Sni443RouteVerify[];
  localBackendPortsForVerify?: number[];
  streamOwnershipProbeSni?: string;
  stamp: string;
}): string {
  const localBackendPorts = input.localBackendPortsForVerify ?? [];
  const streamDir = q(SNI443_STREAM_DIR);
  const streamConf = q(SNI443_STREAM_CONF);
  const manifest = q(SNI443_HTTPS_MANIFEST);
  const realipManifest = q(SNI443_HTTPS_REALIP_MANIFEST);
  const shaManifest = q(SNI443_HTTPS_SHA256_MANIFEST);
  const streamLog = q(SNI443_LOG_PATH);
  const logrotateConf = q(SNI443_LOGROTATE_CONF);
  const backup = q(`/root/vpn-manager-sni443-backup-${input.stamp}.tgz`);
  const includeMarker = SNI443_NGINX_INCLUDE_MARKER;
  const includeMarkerEsc = includeMarker.replace(/\//g, "\\/");
  const ownershipProbeSni =
    input.streamOwnershipProbeSni ?? `sni443-probe.${input.stamp.replace(/[^a-zA-Z0-9-]/g, "-")}.invalid`;

  const disableBlock = input.disableFront
    ? `
rm -f ${streamConf}
sed -i '\\#${includeMarkerEsc}#d' /etc/nginx/nginx.conf
if [ -f ${manifest} ]; then
  python3 - ${input.httpsBackendPort} restore ${manifest} ${realipManifest} ${shaManifest} <<'VPN_MANAGER_SNI443_HTTPS_PY'
${HTTPS_MIGRATE_RESTORE_PY}
VPN_MANAGER_SNI443_HTTPS_PY
  rm -f ${realipManifest} ${shaManifest}
  rm -rf "$(dirname ${manifest})/https-orig-snapshots"
  rm -f ${manifest}
fi
rm -rf ${streamDir}
rm -f ${logrotateConf}
`
    : "";

  const migrateBlock = !input.disableFront
    ? `
if python3 - ${input.httpsBackendPort} needs_migrate ${manifest} ${realipManifest} ${shaManifest} <<'VPN_MANAGER_SNI443_HTTPS_PY'
${HTTPS_MIGRATE_RESTORE_PY}
VPN_MANAGER_SNI443_HTTPS_PY
then
  python3 - ${input.httpsBackendPort} migrate ${manifest} ${realipManifest} ${shaManifest} <<'VPN_MANAGER_SNI443_HTTPS_PY'
${HTTPS_MIGRATE_RESTORE_PY}
VPN_MANAGER_SNI443_HTTPS_PY
fi
`
    : "";

  const baselineBlock =
    input.websiteSnisForVerify.length > 0 && !input.disableFront
      ? websiteBaselineBlock(input.websiteSnisForVerify)
      : `BASELINE_WEBSITE=""`;

  const postReloadVerify =
    !input.disableFront &&
    (input.websiteSnisForVerify.length > 0 ||
      input.routesForVerify.length > 0 ||
      localBackendPorts.length > 0)
      ? `
${routeLogChecks(input.routesForVerify, streamLog)}
${localBackendPorts
  .map((port) => {
    const sniVar = input.websiteSnisForVerify[0]
      ? bashSniVar(0)
      : "localhost";
    const sniRef =
      input.websiteSnisForVerify[0] != null
        ? `\${${sniVar}}`
        : "localhost";
    return `openssl s_client -connect 127.0.0.1:${port} -servername ${sniRef} -tls1_2 </dev/null 2>&1 | grep -qE 'CONNECTED|Cipher|alert' || verify_fail "verify failed: local backend port ${port} TLS"`;
  })
  .join("\n")}
${websitePostChecks(input.websiteSnisForVerify)}
`
      : "";

  const port443Check = !input.disableFront
    ? `
if ! ss -ltnp 2>/dev/null | grep -E ':443[[:space:]]' | grep -qi nginx; then
  verify_fail "port 443 not held by nginx after reload (ss -ltnp)"
fi
${streamOwnershipProbeCheck(streamLog, ownershipProbeSni)}
`
    : "";

  const websiteVarDecl =
    input.websiteSnisForVerify.length > 0 && !input.disableFront
      ? `${declareSniVars(input.websiteSnisForVerify)}\n`
      : "";

  return `set -euo pipefail
STREAM_DIR=${streamDir}
STREAM_CONF=${streamConf}
MANIFEST=${manifest}
REALIP_MANIFEST=${realipManifest}
SHA_MANIFEST=${shaManifest}
BACKUP_TAR=${backup}
STREAM_LOG=${streamLog}
mkdir -p "$STREAM_DIR"
chmod 700 "$STREAM_DIR"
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
  rm -rf "$STREAM_DIR"
  trap - ERR
  exit 1
}
on_apply_err() {
  echo "sni443 host apply failed (line $LINENO): \${BASH_COMMAND}" >&2
  restore_backup
  rm -rf "$STREAM_DIR"
}
trap on_apply_err ERR
if ! grep -rq ngx_stream_module /etc/nginx/modules-enabled /etc/nginx/nginx.conf 2>/dev/null; then
  DEBIAN_FRONTEND=noninteractive apt-get install -y libnginx-mod-stream
fi
if ! grep -q ${q(includeMarker)} /etc/nginx/nginx.conf; then
  echo "include ${includeMarker};" >> /etc/nginx/nginx.conf
fi
${migrateBlock}
${disableBlock}
if [ "${input.disableFront ? "1" : "0"}" = "0" ]; then
  tmp=$(mktemp)
  cat > "$tmp" <<'VPN_MANAGER_SNI443_STREAM_EOF'
${input.streamConf}
VPN_MANAGER_SNI443_STREAM_EOF
  mv -f "$tmp" "$STREAM_CONF"
  chmod 600 "$STREAM_CONF"
fi
if ! nginx -t 2> /tmp/vpn-manager-sni443-nginx-t.err; then
  verify_fail "$(cat /tmp/vpn-manager-sni443-nginx-t.err 2>/dev/null || echo nginx -t failed during sni443 reconcile)"
fi
if [ "${input.disableFront ? "1" : "0"}" = "0" ]; then
  mkdir -p "$(dirname "$STREAM_LOG")"
  touch "$STREAM_LOG" 2>/dev/null || true
  if id www-data >/dev/null 2>&1; then
    chown www-data:adm "$STREAM_LOG" 2>/dev/null || chown www-data:www-data "$STREAM_LOG" 2>/dev/null || true
  elif id nginx >/dev/null 2>&1; then
    chown nginx:adm "$STREAM_LOG" 2>/dev/null || chown nginx:nginx "$STREAM_LOG" 2>/dev/null || true
  fi
  chmod 640 "$STREAM_LOG" 2>/dev/null || true
  cat > ${logrotateConf} <<'VPN_MANAGER_SNI443_LOGROTATE_EOF'
${SNI443_LOG_PATH} {
  daily
  rotate 3
  missingok
  notifempty
  compress
  delaycompress
  create 640 www-data adm
}
VPN_MANAGER_SNI443_LOGROTATE_EOF
  chmod 644 ${logrotateConf} 2>/dev/null || true
fi
${websiteVarDecl}${baselineBlock}
if command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet nginx 2>/dev/null; then
  systemctl reload nginx 2>/dev/null || nginx -s reload
else
  nginx -s reload
fi
if [ "${input.disableFront ? "1" : "0"}" = "0" ]; then
  NGINX_T_DUMP=$(nginx -T 2>/dev/null || true)
  printf '%s\\n' "$NGINX_T_DUMP" | grep -q stream || verify_fail "stream module not loaded after reload"
fi
${port443Check}
${postReloadVerify}
trap - ERR
rm -f "$BACKUP_TAR"
`;
}