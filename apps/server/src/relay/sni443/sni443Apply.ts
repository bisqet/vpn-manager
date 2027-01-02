import {
  SNI443_HTTPS_MANIFEST,
  SNI443_HTTPS_REALIP_MANIFEST,
  SNI443_HTTPS_SHA256_MANIFEST,
  SNI443_LEGACY_NGINX_LOG_PATH,
  SNI443_LOGROTATE_CONF,
  SNI443_LOG_PATH,
  renderSni443LogrotateConf,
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
  return `code=$(curl -k -o /dev/null -s -w '%{http_code}' --max-time 8 --resolve "\${${sniVar}}:443:127.0.0.1" "https://\${${sniVar}}/" 2>/dev/null) || true
code=\${code:-000}
if [ -z "$code" ] || [ "$code" = "000" ]; then
  verify_fail "verify failed: HTTPS probe for \${${sniVar}} failed (curl error or no response)"
fi`;
}

const HTTPS_MIGRATE_RESTORE_PY = `import glob
import hashlib
import os
import pathlib
import re
import sys

backend = int(sys.argv[1])
mode = sys.argv[2]
manifest_path = pathlib.Path(sys.argv[3])
realip_manifest = pathlib.Path(sys.argv[4])
sha_manifest = pathlib.Path(sys.argv[5]) if len(sys.argv) > 5 else None
ORIG_SNAPSHOT_DIR = "https-orig-snapshots"
LISTEN_443 = re.compile(r"^(\\s*)listen\\s+(\\[::\\]:)?443(?!\\d)\\s+ssl(.*);(.*)$")
REAL_IP_LINES = (
    "set_real_ip_from 127.0.0.1;",
    "set_real_ip_from ::1;",
    "real_ip_header proxy_protocol;",
)


def strip_nginx_comment(line: str) -> str:
    if "#" in line:
        line = line.split("#", 1)[0]
    return line.rstrip()


def active_line(line: str) -> str:
    return strip_nginx_comment(line)

def orig_backup_path(store: pathlib.Path, conf: pathlib.Path) -> pathlib.Path:
    digest = hashlib.sha256(str(conf).encode()).hexdigest()[:16]
    return store / f"orig-{digest}.conf"

def nginx_modern_http2() -> bool:
    import subprocess
    try:
        out = subprocess.check_output(["nginx", "-v"], stderr=subprocess.STDOUT, text=True)
    except (subprocess.CalledProcessError, FileNotFoundError, OSError):
        return False
    m = re.search(r"nginx/(\\d+)\\.(\\d+)\\.(\\d+)", out)
    if not m:
        return False
    major, minor, patch = int(m.group(1)), int(m.group(2)), int(m.group(3))
    if major > 1:
        return True
    if minor > 25:
        return True
    if minor == 25 and patch >= 1:
        return True
    return False

def loopback_line(orig_line: str, file_text: str) -> str | None:
    m = LISTEN_443.match(active_line(orig_line))
    if not m:
        return None
    indent, v6, rest, tail = m.group(1), m.group(2), m.group(3), m.group(4)
    host = "[::1]" if v6 else "127.0.0.1"
    rest = (rest or "").strip()
    modern = bool(re.search(r"^\\s*http2\\s+on\\s*;", file_text, re.M))
    if modern:
        rest = re.sub(r"\\bhttp2\\b", "", rest).strip()
    if "proxy_protocol" not in rest:
        rest = f"{rest} proxy_protocol".strip() if rest else "proxy_protocol"
    mid = f" {rest}" if rest else ""
    return f"{indent}listen {host}:{backend} ssl{mid};{tail}"

def replace_loopback_with_public(text: str, backend: int, modern: bool) -> str:
    lines = text.splitlines()
    out = []
    indent = "  "
    replaced = False
    loopback_re = re.compile(
        rf"^(\\s*)listen\\s+(127\\.0\\.0\\.1|\\[::1\\]):{backend}\\s+ssl([^;]*);(.*)$"
    )
    for line in lines:
        m = loopback_re.match(line)
        if not m:
            out.append(line)
            continue
        extras = m.group(3) or ""
        if "proxy_protocol" not in extras:
            out.append(line)
            continue
        if not replaced:
            indent = m.group(1) or "  "
            if modern:
                out.append(f"{indent}listen 443 ssl;")
                out.append(f"{indent}listen [::]:443 ssl;")
            else:
                out.append(f"{indent}listen 443 ssl http2;")
                out.append(f"{indent}listen [::]:443 ssl http2;")
            replaced = True
        continue
    body = "\\n".join(out)
    if not replaced:
        return text
    if modern:
        seen = False
        fixed = []
        for line in body.splitlines():
            if re.match(r"^\\s*http2\\s+on\\s*;", line):
                if not seen:
                    fixed.append(f"{indent}http2 on;")
                    seen = True
                continue
            fixed.append(line)
        if not seen:
            fixed.insert(2 if len(fixed) > 2 else len(fixed), f"{indent}http2 on;")
        body = "\\n".join(fixed)
    return body + ("\\n" if body and not body.endswith("\\n") else "")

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

def partial_restore_file(
    path: pathlib.Path,
    manifest_path: pathlib.Path,
    realip_paths: set[pathlib.Path],
    backend: int,
) -> None:
    if not path.is_file():
        return
    modern = nginx_modern_http2()
    text = path.read_text()
    for raw in manifest_path.read_text().splitlines():
        if not raw.strip():
            continue
        file, orig = raw.split("\\t", 1)
        if pathlib.Path(file.strip()) != path:
            continue
        for variant in (orig.rstrip(), orig.strip()):
            migrated = loopback_line(variant, text)
            if migrated and migrated in text:
                text = text.replace(migrated, variant.rstrip(), 1)
                break
    if path in realip_paths:
        text = strip_real_ip(text)
    text = replace_loopback_with_public(text, backend, modern)
    loopback_re = re.compile(
        rf"^\\s*listen\\s+(127\\.0\\.0\\.1|\\[::1\\]):{backend}\\s+ssl",
        re.M,
    )
    if loopback_re.search(text):
        print(f"partial restore incomplete for {path}: loopback :{backend} ssl still present", file=sys.stderr)
        sys.exit(1)
    path.write_text(text + ("\\n" if text and not text.endswith("\\n") else ""))

def needs_public_migrate(path: pathlib.Path) -> bool:
    if not path.is_file():
        return False
    for line in path.read_text().splitlines():
        act = active_line(line)
        m = LISTEN_443.match(act)
        if not m:
            continue
        if f"127.0.0.1:{backend}" in act or f"[::1]:{backend}" in act:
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
            file_text = path.read_text()
            lines = file_text.splitlines()
            changed = False
            out = []
            for line in lines:
                act = active_line(line)
                m = LISTEN_443.match(act)
                if not m:
                    out.append(line)
                    continue
                if f"127.0.0.1:{backend}" in act or f"[::1]:{backend}" in act:
                    out.append(line)
                    continue
                orig = line.rstrip()
                migrated = loopback_line(line, file_text)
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
            try:
                os.chmod(store, 0o700)
            except OSError:
                pass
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
            if sha_manifest:
                post_hash = file_sha256(path)
                with sha_manifest.open("a") as sf:
                    sf.write(f"{path}\\t{post_hash}\\n")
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
        partial_restore_file(path, manifest_path, realip_paths, backend)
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
    const tlsVar = `SNI443_ROUTE_TLS_OK_${i}`;
    const sniPat = r.sni.replace(/'/g, "'\\''");
    const upstreamPat = r.upstreamName.replace(/'/g, "'\\''");
    return `${offVar}=$(wc -c < ${streamLog} 2>/dev/null | tr -d ' ' || echo 0)
${tlsVar}=0
for _sni443_tls_try in 1 2 3; do
  _sni443_tls_out=$(timeout 5 openssl s_client -servername "\${${v}}" -connect 127.0.0.1:443 </dev/null 2>&1) || true
  if echo "$_sni443_tls_out" | grep -qE 'CONNECTED|Cipher is|SSL-Session'; then
    ${tlsVar}=1
    break
  fi
  sleep 0.3
done
if [ "$${tlsVar}" != "1" ]; then
  verify_fail "verify failed: TLS handshake for route \${${v}} via stream :443 failed"
fi
timeout 3 openssl s_client -servername "\${${v}}" -connect 127.0.0.1:443 -quiet </dev/null >/dev/null 2>&1 || true
sleep 3
${okVar}=0
for _sni443_route_try in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
  while IFS= read -r _sni443_line; do
    case "$_sni443_line" in
      *"sni=${sniPat}"*"backend=${upstreamPat}"*)
        if echo "$_sni443_line" | grep -qE 'status=000'; then
          continue
        fi
        if echo "$_sni443_line" | grep -qE 'status=502'; then
          continue
        fi
        _bytes_sent=$(echo "$_sni443_line" | sed -n 's/.*bytes=\\([0-9][0-9]*\\)\\/.*/\\1/p')
        _bytes_recv=$(echo "$_sni443_line" | sed -n 's/.*bytes=[0-9][0-9]*\\/\\([0-9][0-9]*\\).*/\\1/p')
        if [ -z "$_bytes_sent" ]; then
          continue
        fi
        _has_stream_bytes=0
        if [ "$_bytes_sent" -gt 0 ] 2>/dev/null; then _has_stream_bytes=1; fi
        if [ -n "$_bytes_recv" ] && [ "$_bytes_recv" -gt 0 ] 2>/dev/null; then _has_stream_bytes=1; fi
        if [ "$_has_stream_bytes" -eq 0 ]; then
          continue
        fi
        ${okVar}=1
        break 2
        ;;
    esac
  done < <(tail -c +$(($${offVar} + 1)) ${streamLog} 2>/dev/null || true)
  sleep 0.35
done
sleep 1
if [ "$${okVar}" != "1" ]; then
  _sni443_route_log_hint=$(tail -c +$(($${offVar} + 1)) ${streamLog} 2>/dev/null | tail -n 5 | tr '\\n' '; ' || true)
  verify_fail "verify failed: stream log missing route ${q(r.sni)} backend=${r.upstreamName} (tail=\${_sni443_route_log_hint:-empty})"
fi`;
  });
  return `${sniDecl}
${blocks.join("\n")}`;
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
  const routesForVerifyAll: Sni443RouteVerify[] = input.disableFront
    ? []
    : [
        ...input.routesForVerify,
        { sni: ownershipProbeSni, upstreamName: "https_proxy_hop" },
      ];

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
SNI443_DID_MIGRATE=0
if python3 - ${input.httpsBackendPort} needs_migrate ${manifest} ${realipManifest} ${shaManifest} <<'VPN_MANAGER_SNI443_HTTPS_PY'
${HTTPS_MIGRATE_RESTORE_PY}
VPN_MANAGER_SNI443_HTTPS_PY
then
  python3 - ${input.httpsBackendPort} migrate ${manifest} ${realipManifest} ${shaManifest} <<'VPN_MANAGER_SNI443_HTTPS_PY'
${HTTPS_MIGRATE_RESTORE_PY}
VPN_MANAGER_SNI443_HTTPS_PY
  SNI443_DID_MIGRATE=1
fi
_rem_pub_443=$(_sni443_public_http_443_ssl_remaining)
if [ -n "$_rem_pub_443" ]; then
  verify_fail "migrate incomplete: public http :443 ssl remains: $_rem_pub_443"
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
      routesForVerifyAll.length > 0 ||
      localBackendPorts.length > 0)
      ? `
${routeLogChecks(routesForVerifyAll, streamLog)}
${localBackendPorts
  .map((port) => {
    const sniVar = input.websiteSnisForVerify[0]
      ? bashSniVar(0)
      : "localhost";
    const sniRef =
      input.websiteSnisForVerify[0] != null
        ? `\${${sniVar}}`
        : "localhost";
    return `_sni443_lb_tls_out=$(openssl s_client -connect 127.0.0.1:${port} -servername ${sniRef} -tls1_2 </dev/null 2>&1) || true
echo "$_sni443_lb_tls_out" | grep -qE 'CONNECTED|Cipher|alert' || verify_fail "verify failed: local backend port ${port} TLS"`;
  })
  .join("\n")}
${websitePostChecks(input.websiteSnisForVerify)}
`
      : "";

  const port443Check = !input.disableFront
    ? `
_sni443_assert_stream_holds_443() {
  _sni443_nginx_t_active_stream_listen_443 || verify_fail "stream front missing active listen :443 in nginx -T"
  _sni443_ss_nginx_listens_443 || verify_fail "nginx not listening on tcp :443 (ss -ltnp)"
}
_sni443_assert_stream_holds_443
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
SNI443_STREAM_MODULE_INSTALLED=0
SNI443_NGINX_RELOAD_COUNT=0
SNI443_NGINX_RESTART_COUNT=0
mkdir -p "$STREAM_DIR"
chmod 700 "$STREAM_DIR"
tar -czf "$BACKUP_TAR" -C / etc/nginx
_sni443_prune_old_backups() {
  _old=$(ls -t /root/vpn-manager-sni443-backup-*.tgz 2>/dev/null | tail -n +2 || true)
  if [ -n "$_old" ]; then
    printf '%s\\n' "$_old" | xargs -r rm -f
  fi
}
_sni443_nginx_strip_comment() {
  local line="\${1%%#*}"
  line="\${line%"\${line##*[![:space:]]}"}"
  line="\${line#"\${line%%[![:space:]]*}"}"
  printf '%s' "$line"
}
_sni443_nginx_active_lines_from_path() {
  local path="$1" line active
  [ -f "$path" ] || return 0
  while IFS= read -r line || [ -n "$line" ]; do
    active="$(_sni443_nginx_strip_comment "$line")"
    [ -n "\${active//[[:space:]]/}" ] || continue
    printf '%s\\n' "$active"
  done < "$path"
}
_sni443_public_http_443_ssl_remaining() {
  local out="" path active
  for path in /etc/nginx/conf.d/* /etc/nginx/sites-enabled/*; do
    [ -f "$path" ] || continue
    while IFS= read -r active || [ -n "$active" ]; do
      [[ "$active" =~ ^[[:space:]]*listen[[:space:]]+(\\[::\\]:)?443([^0-9]|$) ]] || continue
      [[ "$active" =~ ssl ]] || continue
      [[ "$active" =~ 127\\.0\\.0\\.1:|[[:space:]]\\[::1\\]: ]] && continue
      out+="\${path}:\${active}"$'\\n'
    done < <(_sni443_nginx_active_lines_from_path "$path")
  done
  printf '%s' "$out"
}
_sni443_nginx_t_active_stream_listen_443() {
  local line active
  while IFS= read -r line; do
    active="$(_sni443_nginx_strip_comment "$line")"
    [[ "$active" =~ listen[[:space:]]+(\\[::\\]:)?443([^0-9]|$) ]] && return 0
  done < <(printf '%s\\n' "$NGINX_T_DUMP" | grep -A500 'vpn-manager sni443 stream front')
  return 1
}
_sni443_ss_nginx_listens_443() {
  local ssout
  ssout=$(ss -ltnp 2>/dev/null | grep -E ':443[[:space:]]|\\[::\\]:443[[:space:]]' || true)
  if [ -n "$ssout" ] && echo "$ssout" | grep -q nginx; then
    return 0
  fi
  if [ -n "$ssout" ] && echo "$ssout" | grep -qE 'users:\\(\\(\"'; then
    return 1
  fi
  pgrep -x nginx >/dev/null 2>&1 && ss -ltn 2>/dev/null | grep -qE ':443[[:space:]]|\\[::\\]:443[[:space:]]'
}
_sni443_nginx_master_pid() {
  for _pf in /run/nginx.pid /var/run/nginx.pid; do
    if [ -r "$_pf" ]; then
      tr -d '[:space:]' < "$_pf"
      return 0
    fi
  done
  return 1
}
_sni443_nginx_pid_snapshot() {
  ps -eo pid=,args= 2>/dev/null | grep '[n]ginx' | sort -n || true
}
_sni443_log_post_cycle_ss() {
  echo "-- sni443 post-cycle ss :443 --" >&2
  ss -ltn 2>&1 | grep -E ':443|\\[::\\]:443' >&2 || true
  ps aux 2>/dev/null | grep '[n]ginx' >&2 || true
}
_sni443_nginx_reload() {
  SNI443_NGINX_RELOAD_COUNT=$((SNI443_NGINX_RELOAD_COUNT + 1))
  SNI443_NGINX_PIDS_BEFORE_RELOAD="$(_sni443_nginx_pid_snapshot)"
  SNI443_RELOAD_VIA="kill -HUP master"
  : > /tmp/sni443-nginx-reload.err 2>/dev/null || true
  if [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet nginx 2>/dev/null; then
    SNI443_RELOAD_VIA="systemctl reload nginx"
    if ! systemctl reload nginx 2>/tmp/sni443-nginx-reload.err; then
      SNI443_RELOAD_VIA="systemctl reload failed; kill -HUP master"
    fi
  fi
  case "\${SNI443_RELOAD_VIA}" in
    "systemctl reload nginx") ;;
    *)
      _mp=$(_sni443_nginx_master_pid 2>/dev/null || true)
      if [ -n "$_mp" ] && kill -0 "$_mp" 2>/dev/null; then
        SNI443_RELOAD_VIA="kill -HUP $_mp"
        if ! kill -HUP "$_mp" 2>>/tmp/sni443-nginx-reload.err; then
          SNI443_RELOAD_VIA="kill -HUP failed; nginx -s reload"
          nginx -s reload -c /etc/nginx/nginx.conf 2>>/tmp/sni443-nginx-reload.err || SNI443_RELOAD_VIA="nginx -s reload failed"
        fi
      elif ! pgrep -x nginx >/dev/null 2>&1; then
        SNI443_RELOAD_VIA="nginx start (no master)"
        nginx -c /etc/nginx/nginx.conf 2>/tmp/sni443-nginx-start.err || SNI443_RELOAD_VIA="nginx start failed"
      else
        SNI443_RELOAD_VIA="nginx -s reload"
        nginx -s reload -c /etc/nginx/nginx.conf 2>>/tmp/sni443-nginx-reload.err || SNI443_RELOAD_VIA="nginx -s reload failed"
      fi
      ;;
  esac
  SNI443_NGINX_PIDS_AFTER_RELOAD="$(_sni443_nginx_pid_snapshot)"
  _sni443_log_post_cycle_ss
}
_sni443_wait_tcp_443() {
  for _sni443_wait_443 in $(seq 1 25); do
    if _sni443_ss_nginx_listens_443; then
      return 0
    fi
    sleep 0.2
  done
  return 1
}
_sni443_nginx_reopen_logs() {
  _mp=$(_sni443_nginx_master_pid 2>/dev/null || true)
  if [ -n "$_mp" ] && kill -0 "$_mp" 2>/dev/null; then
    kill -USR1 "$_mp" 2>/dev/null || nginx -s reopen 2>/dev/null || true
  fi
}
_sni443_nginx_restart() {
  SNI443_NGINX_RESTART_COUNT=$((SNI443_NGINX_RESTART_COUNT + 1))
  SNI443_NGINX_PIDS_BEFORE_RELOAD="$(_sni443_nginx_pid_snapshot)"
  SNI443_RELOAD_VIA="nginx stop; nginx start"
  nginx -s stop 2>/dev/null || true
  _sni443_nginx_master_pid 2>/dev/null | xargs -r kill 2>/dev/null || true
  sleep 1
  nginx 2>/tmp/sni443-nginx-start.err || SNI443_RELOAD_VIA="nginx start failed"
  SNI443_NGINX_PIDS_AFTER_RELOAD="$(_sni443_nginx_pid_snapshot)"
  _sni443_log_post_cycle_ss
}
_sni443_ensure_nginx_running() {
  if pgrep -x nginx >/dev/null 2>&1; then
    return 0
  fi
  if [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1; then
    systemctl start nginx 2>/tmp/sni443-nginx-start.err || true
  fi
  if ! pgrep -x nginx >/dev/null 2>&1; then
    nginx 2>/tmp/sni443-nginx-start.err || true
  fi
  if ! pgrep -x nginx >/dev/null 2>&1; then
    echo "rollback: nginx failed to start after restore" >&2
    return 1
  fi
  if ! ss -ltnp 'sport = :443' 2>/dev/null | grep -q nginx; then
    _sni443_nginx_reload || true
  fi
  return 0
}
_sni443_assert_nginx_cycle_ok() {
  case "\${SNI443_RELOAD_VIA:-}" in
    *failed*|*"start failed"*)
      verify_fail "nginx reload/restart failed: \${SNI443_RELOAD_VIA} $(tr '\\n' ' ' </tmp/sni443-nginx-reload.err 2>/dev/null || true) $(tr '\\n' ' ' </tmp/sni443-nginx-start.err 2>/dev/null || true)"
      ;;
  esac
}
sni443_dump_verify_diagnostics() {
  echo "=== sni443 verify diagnostics ===" >&2
  nginx -v 2>&1 >&2 || true
  echo "-- reload path: \${SNI443_RELOAD_VIA:-unknown} --" >&2
  echo "-- nginx pids before reload --" >&2
  printf '%s\\n' "\${SNI443_NGINX_PIDS_BEFORE_RELOAD:-}" >&2
  echo "-- nginx pids after reload --" >&2
  printf '%s\\n' "\${SNI443_NGINX_PIDS_AFTER_RELOAD:-}" >&2
  echo "-- ss :443 --" >&2
  ss -ltnp 'sport = :443' 2>&1 >&2 || ss -ltnp 2>&1 | grep ':443' >&2 || true
  echo "-- nginx processes --" >&2
  ps aux 2>/dev/null | grep '[n]ginx' >&2 || true
  for _pf in /run/nginx.pid /var/run/nginx.pid; do
    [ -f "$_pf" ] && echo "pidfile $_pf=$(cat "$_pf" 2>/dev/null)" >&2
  done
  echo "-- systemctl --" >&2
  if command -v systemctl >/dev/null 2>&1; then
    file "$(command -v systemctl)" 2>&1 >&2 || true
    systemctl is-system-running 2>&1 >&2 || true
    systemctl status nginx 2>&1 | head -20 >&2 || true
  else
    echo "no systemctl binary" >&2
  fi
  echo "-- nginx -T (stream|access_log|listen.*443) --" >&2
  nginx -T 2>/dev/null | grep -nE 'stream|access_log|listen .*443' >&2 || true
  echo "-- stream log file --" >&2
  ls -la "$STREAM_LOG" 2>&1 >&2 || true
  echo "-- /var/log/nginx/error.log tail --" >&2
  tail -n 40 /var/log/nginx/error.log 2>&1 >&2 || true
  echo "-- stream log tail --" >&2
  tail -n 20 "$STREAM_LOG" 2>&1 >&2 || true
  echo "=== end sni443 diagnostics ===" >&2
}
_sni443_backup_had_stream() {
  _sni443_tar_list=$(tar -tzf "$BACKUP_TAR" 2>/dev/null || true)
  printf '%s\\n' "$_sni443_tar_list" | grep -E 'etc/nginx/vpn-manager-sni443/stream\\.conf$' >/dev/null
}
_sni443_discard_partial_enable() {
  if ! _sni443_backup_had_stream; then
    rm -rf "$STREAM_DIR"
    rm -f ${logrotateConf}
    sed -i '\\#${includeMarkerEsc}#d' /etc/nginx/nginx.conf 2>/dev/null || true
  fi
}
restore_backup() {
  tar -xzf "$BACKUP_TAR" -C /
  if pgrep -x nginx >/dev/null 2>&1; then
    _sni443_nginx_reload || true
  else
    _sni443_ensure_nginx_running || true
  fi
}
verify_fail() {
  echo "$*" >&2
  sni443_dump_verify_diagnostics
  restore_backup
  _sni443_discard_partial_enable
  _sni443_ensure_nginx_running || true
  rm -f "$BACKUP_TAR"
  _sni443_prune_old_backups
  trap - ERR
  exit 1
}
on_apply_err() {
  echo "sni443 host apply failed (line $LINENO): \${BASH_COMMAND}" >&2
  restore_backup
  _sni443_discard_partial_enable
  _sni443_ensure_nginx_running || true
  rm -f "$BACKUP_TAR"
  _sni443_prune_old_backups
  trap - ERR
  exit 1
}
trap on_apply_err ERR
if ! grep -R -q ngx_stream_module /etc/nginx/modules-enabled /etc/nginx/nginx.conf 2>/dev/null; then
  DEBIAN_FRONTEND=noninteractive apt-get install -y libnginx-mod-stream
  SNI443_STREAM_MODULE_INSTALLED=1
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
  rm -f ${q(SNI443_LEGACY_NGINX_LOG_PATH)} 2>/dev/null || true
  cat > ${logrotateConf} <<'VPN_MANAGER_SNI443_LOGROTATE_EOF'
${renderSni443LogrotateConf()}VPN_MANAGER_SNI443_LOGROTATE_EOF
  chmod 644 ${logrotateConf} 2>/dev/null || true
fi
${websiteVarDecl}${baselineBlock}
if [ "\${SNI443_STREAM_MODULE_INSTALLED:-0}" = "1" ]; then
  _sni443_nginx_restart
elif [ "${input.disableFront ? "1" : "0"}" = "0" ] && ! pgrep -x nginx >/dev/null 2>&1; then
  _sni443_nginx_restart
else
  _sni443_nginx_reload
fi
if [ "\${SNI443_DID_MIGRATE:-0}" = "1" ]; then
  sleep 1
  _sni443_nginx_reload
  sleep 12
fi
_sni443_assert_nginx_cycle_ok
if [ "${input.disableFront ? "1" : "0"}" = "0" ]; then
  _sni443_wait_tcp_443 || verify_fail "no nginx tcp :443 listener after reload (ss -ltnp)"
fi
if [ "${input.disableFront ? "1" : "0"}" = "0" ]; then
  mkdir -p "$(dirname "$STREAM_LOG")"
  if [ ! -e "$STREAM_LOG" ]; then
    if ! install -o www-data -g adm -m 640 /dev/null "$STREAM_LOG" 2>/dev/null; then
      touch "$STREAM_LOG"
      chown www-data:adm "$STREAM_LOG" 2>/dev/null || true
      chmod 640 "$STREAM_LOG" 2>/dev/null || true
    fi
  else
    chown www-data:adm "$STREAM_LOG" 2>/dev/null || true
    chmod 640 "$STREAM_LOG" 2>/dev/null || true
  fi
  _sni443_nginx_reopen_logs
  NGINX_T_DUMP=$(nginx -T 2>/dev/null || true)
  printf '%s\\n' "$NGINX_T_DUMP" | grep -q stream || verify_fail "stream module not loaded after reload"
fi
${port443Check}
${postReloadVerify}
trap - ERR
echo "sni443-nginx-lifecycle: reloads=\${SNI443_NGINX_RELOAD_COUNT} restarts=\${SNI443_NGINX_RESTART_COUNT} via=\${SNI443_RELOAD_VIA:-}" >&2
rm -f "$BACKUP_TAR"
_sni443_prune_old_backups
`;
}