import type { LocalExecFn } from "../vpn/mgmtTunnelPortalApply";

export const VPN_MANAGER_NGINX_BACKUP_ROOT = "/var/backups/vpn-manager/nginx";
export const VPN_MANAGER_NGINX_LOCK_PATH = "/run/vpn-manager/nginx-apply.lock";

export const MGMT_TUNNEL_NGINX_BACKUP_STAMP = "vpn-manager-mgmt-nginx";
export const CDN_ENDPOINT_NGINX_BACKUP_STAMP = "vpn-manager-cdn-nginx";

export type NginxApplyOutcome = {
  nginxConfigured: boolean;
  nginxError?: string;
  rolledBack?: boolean;
  rollbackRetestOk?: boolean;
  failedPath?: string;
};

export type NginxListenSslStyle = "legacy_http2_on_listen" | "modern_http2_directive";

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function encodeNginxBackupBasename(logicalPath: string): string {
  const trimmed = logicalPath.replace(/^\//, "");
  return trimmed.replace(/\//g, "__");
}

/** Strip `#` comments (naive; sufficient for listen discovery). */
export function stripNginxHashComments(text: string): string {
  return text
    .split("\n")
    .map((line) => {
      const idx = line.indexOf("#");
      if (idx < 0) return line;
      return line.slice(0, idx);
    })
    .join("\n");
}

export function listenSpecHasHttpsPort(spec: string): boolean {
  const ports = spec.match(/(?<![0-9])(\d{2,5})(?![0-9])/g) ?? [];
  if (ports.some((p) => p === "443" || p === "8443")) return true;
  if (/\bssl\b/.test(spec) && /\bproxy_protocol\b/.test(spec)) {
    if (/127\.0\.0\.1:\d+/.test(spec) || /\[::1\]:\d+/.test(spec)) return true;
  }
  return false;
}

export function serverBlockListensOnHttpsPort(block: string): boolean {
  const stripped = stripNginxHashComments(block);
  const listenRe = /\blisten\s+([^;]+);/gm;
  let match: RegExpExecArray | null;
  while ((match = listenRe.exec(stripped)) !== null) {
    if (listenSpecHasHttpsPort(match[1])) return true;
  }
  return false;
}

/** @deprecated Use serverBlockListensOnHttpsPort */
export function serverBlockListensOn443(block: string): boolean {
  return serverBlockListensOnHttpsPort(block);
}

export function shouldSkipNginxDiscoveryBasename(basename: string): boolean {
  if (basename.endsWith("~")) return true;
  if (basename.includes(".bak")) return true;
  if (basename.endsWith(".swp")) return true;
  if (basename.includes(".dpkg-")) return true;
  if (basename.includes(".vpn-manager-")) return true;
  if (basename.endsWith(".tmp")) return true;
  return false;
}

export function parseNginxVersionLine(output: string): {
  major: number;
  minor: number;
  patch: number;
} | null {
  const m = output.match(/nginx\/(\d+)\.(\d+)\.(\d+)/i);
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) };
}

export function nginxVersionSupportsHttp2Directive(version: {
  major: number;
  minor: number;
  patch: number;
}): boolean {
  if (version.major !== 1) return version.major > 1;
  if (version.minor > 25) return true;
  if (version.minor < 25) return false;
  return version.patch >= 1;
}

export function nginxListenSslStyleFromVersion(output: string): NginxListenSslStyle {
  const parsed = parseNginxVersionLine(output);
  if (!parsed) return "legacy_http2_on_listen";
  return nginxVersionSupportsHttp2Directive(parsed)
    ? "modern_http2_directive"
    : "legacy_http2_on_listen";
}

export async function detectNginxListenSslStyle(exec: LocalExecFn): Promise<NginxListenSslStyle> {
  const res = await exec(`nginx -v 2>&1 || true`);
  const line = `${res.stderr}\n${res.stdout}`;
  return nginxListenSslStyleFromVersion(line);
}

export function renderNginxSslListenBlock(args: {
  ports: number[];
  style: NginxListenSslStyle;
  indent?: string;
  includeIpv6?: boolean;
}): string {
  const indent = args.indent ?? "  ";
  const ipv6 = args.includeIpv6 !== false;
  const lines: string[] = [];
  for (const port of args.ports) {
    if (args.style === "modern_http2_directive") {
      lines.push(`${indent}listen ${port} ssl;`);
      if (ipv6) lines.push(`${indent}listen [::]:${port} ssl;`);
    } else {
      lines.push(`${indent}listen ${port} ssl http2;`);
      if (ipv6) lines.push(`${indent}listen [::]:${port} ssl http2;`);
    }
  }
  if (args.style === "modern_http2_directive") {
    lines.push(`${indent}http2 on;`);
  }
  return lines.join("\n");
}

export function renderMigrateStaleVpnManagerNginxBackupsScript(): string {
  return `
install -d -m 700 ${shellQuote(VPN_MANAGER_NGINX_BACKUP_ROOT)}
_MIGRATE_STALE_DIR=""
shopt -s nullglob
for _inc_dir in /etc/nginx/sites-enabled /etc/nginx/conf.d; do
  [ -d "$_inc_dir" ] || continue
  for _stale in \\
    "$_inc_dir"/*.vpn-manager-mgmt-nginx.bak* \\
    "$_inc_dir"/*.vpn-manager-cdn-nginx.bak* \\
    "$_inc_dir"/*.vpn-manager*.bak*; do
    [ -e "$_stale" ] || continue
    _base=$(basename "$_stale")
    case "$_base" in
      *.vpn-manager*) ;;
      *) continue ;;
    esac
    if [ -z "$_MIGRATE_STALE_DIR" ]; then
      _MIGRATE_STALE_DIR=$(mktemp -d ${shellQuote(`${VPN_MANAGER_NGINX_BACKUP_ROOT}/stale-migrate.XXXXXX`)})
      chmod 700 "$_MIGRATE_STALE_DIR"
    fi
    _dest="$_MIGRATE_STALE_DIR/\${_base}.$(date +%s).$$"
    if mv "$_stale" "$_dest" 2>/dev/null; then
      echo "vpn-manager: moved stale nginx backup out of include dir: $_stale -> $_dest" >&2
    fi
  done
  for _other_bak in "$_inc_dir"/*.bak*; do
    [ -e "$_other_bak" ] || continue
    _ob=$(basename "$_other_bak")
    case "$_ob" in *.vpn-manager*) continue ;; esac
    echo "vpn-manager: unrelated .bak in nginx include dir (left in place): $_other_bak" >&2
  done
done
`;
}

export function renderDiscoverNginxVhostFilesShell(patterns: readonly string[]): string {
  const patternQs = patterns.map((p) => shellQuote(p)).join(" ");
  return `
shopt -s nullglob
_seen_realpaths=""
should_skip_nginx_name() {
  local n="$1"
  case "$n" in
    *~|*.swp|*.tmp) return 0 ;;
  esac
  case "$n" in
    *.bak*) return 0 ;;
    *.dpkg-*) return 0 ;;
    *.vpn-manager-*) return 0 ;;
  esac
  return 1
}
for pattern in ${patternQs}; do
  for f in $pattern; do
    [ -f "$f" ] || [ -L "$f" ] || continue
    _bn=$(basename "$f")
    if should_skip_nginx_name "$_bn"; then continue; fi
    _rp=$(readlink -f "$f" 2>/dev/null || echo "$f")
    case "$_seen_realpaths" in *"|$_rp|"*) continue ;; esac
    _seen_realpaths="$_seen_realpaths|$_rp|"
    echo "$f"
  done
done
`;
}

export type VpnManagerNginxFileWrite = {
  path: string;
  content: string;
};

export function renderVpnManagerNginxTransactionalApplyScript(args: {
  writes: readonly VpnManagerNginxFileWrite[];
  normalizeManagedMode?: boolean;
}): string {
  const writeEntries = args.writes.filter((w) => w.path.trim().length > 0);
  const normalize = args.normalizeManagedMode !== false;

  const perFileSetup = writeEntries
    .map((w, i) => {
      const pathQ = shellQuote(w.path);
      const heredocTag = `VPN_MANAGER_NGINX_CMP_${i}`;
      return `_VPNMGR_PATH_${i}=${pathQ}
_VPNMGR_BAK_OK_${i}=0
_VPNMGR_WROTE_CONTENT_${i}=0
_VPNMGR_MODE_TOUCH_${i}=0
_VPNMGR_INFLIGHT_${i}=0
_VPNMGR_TARGET_${i}=""
_VPNMGR_HAD_${i}=0
_VPNMGR_SKIP_FILE_${i}=0
_VPNMGR_CONTENT_SAME_${i}=0
_VPNMGR_NEW_${i}=$(cat <<'${heredocTag}'
${w.content}
${heredocTag}
)`;
    })
    .join("\n");

  const planFiles = writeEntries
    .map((w, i) => {
      const pathQ = shellQuote(w.path);
      const modeCheck = normalize
        ? `if vpnmgr_file_needs_mode_norm "$_VPNMGR_TARGET_${i}"; then _VPNMGR_DO_MODE_${i}=1; fi`
        : "";
      return `_VPNMGR_TARGET_${i}=$(vpnmgr_resolve_write_target ${pathQ})
_VPNMGR_DO_CONTENT_${i}=0
_VPNMGR_DO_MODE_${i}=0
if [ -f "$_VPNMGR_TARGET_${i}" ]; then
  _VPNMGR_HAD_${i}=1
  if [ "$(cat "$_VPNMGR_TARGET_${i}")" = "$_VPNMGR_NEW_${i}" ]; then
    _VPNMGR_CONTENT_SAME_${i}=1
  else
    _VPNMGR_DO_CONTENT_${i}=1
  fi
  ${modeCheck}
else
  if [ -n "$_VPNMGR_NEW_${i}" ]; then
    _VPNMGR_DO_CONTENT_${i}=1
  fi
fi
if [ "$_VPNMGR_DO_CONTENT_${i}" = 0 ] && [ "$_VPNMGR_DO_MODE_${i}" = 0 ]; then
  _VPNMGR_SKIP_FILE_${i}=1
fi`;
    })
    .join("\n");

  const backupBlocks = writeEntries
    .map((w, i) => {
      const encoded = encodeNginxBackupBasename(w.path);
      return `if [ "$_VPNMGR_SKIP_FILE_${i}" = 1 ]; then
  :
else
  if [ -f "$_VPNMGR_TARGET_${i}" ] || [ -L "$_VPNMGR_TARGET_${i}" ]; then
    if ! cp -a "$_VPNMGR_TARGET_${i}" "$_VPNMGR_BACKUP_DIR/${encoded}"; then
      echo "vpn-manager: backup failed for $_VPNMGR_TARGET_${i}; no nginx files were modified" >&2
      _VPNMGR_BACKUP_ABORT=1
      exit 3
    fi
  else
    : > "$_VPNMGR_BACKUP_DIR/${encoded}.missing"
  fi
  _VPNMGR_BAK_OK_${i}=1
fi`;
    })
    .join("\n");

  const writeBlocks = writeEntries
    .map((w, i) => {
      const heredocTag = `VPN_MANAGER_NGINX_WRITE_${i}_EOF`;
      const chmodLine = normalize
        ? `chown root:root "$_VPNMGR_TARGET_${i}" 2>/dev/null || true
chmod 0644 "$_VPNMGR_TARGET_${i}"`
        : "";
      const contentWrite = `_VPNMGR_INFLIGHT_${i}=1
_tmp_${i}=$(mktemp "$(dirname "$_VPNMGR_TARGET_${i}")/.vpnmgr-ngx.XXXXXX")
cat > "$_tmp_${i}" <<'${heredocTag}'
${w.content}
${heredocTag}
mv -f "$_tmp_${i}" "$_VPNMGR_TARGET_${i}"
${chmodLine}
_VPNMGR_INFLIGHT_${i}=0
_VPNMGR_WROTE_CONTENT_${i}=1`;
      const modeOnly = normalize
        ? `chown root:root "$_VPNMGR_TARGET_${i}" 2>/dev/null || true
chmod 0644 "$_VPNMGR_TARGET_${i}"
_VPNMGR_MODE_TOUCH_${i}=1`
        : "";
      return `if [ "$_VPNMGR_SKIP_FILE_${i}" = 1 ]; then
  :
elif [ "$_VPNMGR_DO_CONTENT_${i}" = 1 ]; then
${contentWrite}
elif [ "$_VPNMGR_DO_MODE_${i}" = 1 ]; then
${modeOnly}
fi`;
    })
    .join("\n");

  const restoreBlocks = writeEntries
    .map((w, i) => {
      const encoded = encodeNginxBackupBasename(w.path);
      return `if [ "$_VPNMGR_BAK_OK_${i}" = 1 ]; then
  if [ "$_VPNMGR_WROTE_CONTENT_${i}" = 1 ] || [ "$_VPNMGR_MODE_TOUCH_${i}" = 1 ] || [ "$_VPNMGR_INFLIGHT_${i}" = 1 ]; then
  if [ -f "$_VPNMGR_BACKUP_DIR/${encoded}.missing" ]; then
    rm -f "$_VPNMGR_TARGET_${i}"
  elif [ -e "$_VPNMGR_BACKUP_DIR/${encoded}" ]; then
    cp -a "$_VPNMGR_BACKUP_DIR/${encoded}" "$_VPNMGR_TARGET_${i}"
    if [ "$_VPNMGR_HAD_${i}" = 1 ]; then
      chown --reference="$_VPNMGR_BACKUP_DIR/${encoded}" "$_VPNMGR_TARGET_${i}" 2>/dev/null || true
      chmod --reference="$_VPNMGR_BACKUP_DIR/${encoded}" "$_VPNMGR_TARGET_${i}" 2>/dev/null || true
    fi
  fi
  fi
fi`;
    })
    .join("\n");

  const changeDetect = writeEntries
    .map(
      (_, i) =>
        `[ "$_VPNMGR_DO_CONTENT_${i}" = 1 ] && _VPNMGR_ANY_CONTENT_CHANGE=1
[ "$_VPNMGR_DO_MODE_${i}" = 1 ] && _VPNMGR_ANY_MODE_CHANGE=1`,
    )
    .join("\n");

  return `set -euo pipefail

if ! command -v nginx >/dev/null 2>&1; then
  echo "nginx is not installed" >&2
  exit 2
fi

NGINX_PREFIX="\${VPN_MANAGER_NGINX_PREFIX:-}"
NGINX_CONF="\${VPN_MANAGER_NGINX_CONF:-}"
vpnmgr_nginx_test() {
  if [ -n "$NGINX_CONF" ]; then nginx -t -c "$NGINX_CONF" "$@";
  elif [ -n "$NGINX_PREFIX" ]; then nginx -t -p "$NGINX_PREFIX" "$@";
  else nginx -t "$@"; fi
}
vpnmgr_nginx_reload() {
  if [ -n "$NGINX_CONF" ]; then nginx -s reload -c "$NGINX_CONF" 2>/dev/null;
  elif [ -n "$NGINX_PREFIX" ]; then nginx -s reload -p "$NGINX_PREFIX" 2>/dev/null;
  else nginx -s reload 2>/dev/null; fi
}
vpnmgr_resolve_write_target() {
  local p="$1"
  if [ -L "$p" ]; then
    readlink -f "$p" 2>/dev/null || readlink "$p"
  else
    printf '%s' "$p"
  fi
}
vpnmgr_file_needs_mode_norm() {
  [ -f "$1" ] || return 1
  local p o
  p=$(stat -c '%a' "$1" 2>/dev/null || echo 0)
  o=$(stat -c '%u:%g' "$1" 2>/dev/null || echo x)
  [ "$p" = "644" ] && [ "$o" = "0:0" ] && return 1
  return 0
}
vpnmgr_do_reload() {
  if [ "\${VPN_MANAGER_NGINX_TEST_FORCE_RELOAD_FAIL:-}" = "1" ]; then return 1; fi
  if command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet nginx 2>/dev/null; then
    systemctl reload nginx
  else
    vpnmgr_nginx_reload
  fi
}
vpnmgr_prune_apply_backup_dirs() {
  local d count=0
  for d in $(ls -1dt ${shellQuote(`${VPN_MANAGER_NGINX_BACKUP_ROOT}/apply.*`)} 2>/dev/null); do
    count=$((count + 1))
    [ "$count" -le 5 ] && continue
    rm -rf "$d"
  done
}
vpnmgr_emit_rollback_status() {
  if [ "$_VPNMGR_ROLLBACK_EMITTED" = 1 ]; then return 0; fi
  _VPNMGR_ROLLBACK_EMITTED=1
  echo "VPN_MANAGER_NGINX_ROLLBACK_DONE=1"
  echo "VPN_MANAGER_NGINX_RETEST_OK=\$_VPNMGR_RETEST_OK"
}

install -d "$(dirname ${shellQuote(VPN_MANAGER_NGINX_LOCK_PATH)})"
exec 9>${shellQuote(VPN_MANAGER_NGINX_LOCK_PATH)}
flock -w 120 9 || { echo "vpn-manager: nginx apply lock timeout" >&2; exit 4; }

${renderMigrateStaleVpnManagerNginxBackupsScript()}

_VPNMGR_SUCCESS=0
_VPNMGR_ROLLED_BACK=0
_VPNMGR_ROLLBACK_EMITTED=0
_VPNMGR_RETEST_OK=0
_VPNMGR_BACKUP_ABORT=0
_VPNMGR_BACKUP_DIR=$(mktemp -d ${shellQuote(`${VPN_MANAGER_NGINX_BACKUP_ROOT}/apply.XXXXXX`)})
chmod 700 "$_VPNMGR_BACKUP_DIR"
install -d -m 755 /etc/nginx/snippets /etc/nginx/conf.d /etc/nginx/sites-enabled /etc/nginx/sites-available 2>/dev/null || true

${perFileSetup}

vpnmgr_rollback() {
  if [ "$_VPNMGR_SUCCESS" = 1 ] || [ "$_VPNMGR_BACKUP_ABORT" = 1 ]; then return 0; fi
  if [ "$_VPNMGR_ROLLED_BACK" = 1 ]; then return 0; fi
  _VPNMGR_ROLLED_BACK=1
${restoreBlocks}
  vpnmgr_nginx_reload || true
  if vpnmgr_nginx_test 2>/dev/null; then _VPNMGR_RETEST_OK=1; fi
  vpnmgr_emit_rollback_status
}

vpnmgr_on_signal() {
  vpnmgr_rollback
  trap - ERR INT TERM
  exit 130
}

vpnmgr_on_exit() {
  if [ "$_VPNMGR_SUCCESS" = 1 ]; then
    rm -rf "$_VPNMGR_BACKUP_DIR"
    vpnmgr_prune_apply_backup_dirs
  elif [ -n "\${_VPNMGR_BACKUP_DIR:-}" ]; then
    vpnmgr_prune_apply_backup_dirs
  fi
}

trap 'vpnmgr_rollback; exit 1' ERR
trap 'vpnmgr_on_signal' INT TERM
trap 'vpnmgr_on_exit' EXIT

${planFiles}

_VPNMGR_ANY_CONTENT_CHANGE=0
_VPNMGR_ANY_MODE_CHANGE=0
${changeDetect || ":"}

if [ "$_VPNMGR_ANY_CONTENT_CHANGE" != 1 ] && [ "$_VPNMGR_ANY_MODE_CHANGE" != 1 ]; then
  _VPNMGR_SUCCESS=1
  trap - ERR INT TERM
  echo "VPN_MANAGER_NGINX_NOOP=1"
  exit 0
fi

${backupBlocks}

${writeBlocks}

if [ "$_VPNMGR_ANY_CONTENT_CHANGE" != 1 ]; then
  _VPNMGR_SUCCESS=1
  trap - ERR INT TERM
  echo "VPN_MANAGER_NGINX_OK=1"
  exit 0
fi

_NGINX_TEST_OUT=$(vpnmgr_nginx_test 2>&1) || {
  echo "$_NGINX_TEST_OUT" >&2
  vpnmgr_rollback
  trap - ERR INT TERM
  echo "vpn-manager: nginx -t failed after apply; rolled back" >&2
  exit 1
}

if ! vpnmgr_do_reload; then
  echo "vpn-manager: nginx reload failed; rolling back" >&2
  vpnmgr_rollback
  trap - ERR INT TERM
  vpnmgr_nginx_test 2>&1 || true
  vpnmgr_nginx_reload || true
  exit 1
fi

_VPNMGR_SUCCESS=1
trap - ERR INT TERM
echo "VPN_MANAGER_NGINX_OK=1"
`;
}

export function parseNginxApplyScriptOutcome(res: {
  code: number;
  stdout: string;
  stderr: string;
}): NginxApplyOutcome {
  const merged = `${res.stdout}\n${res.stderr}`;
  const rolledBack = /VPN_MANAGER_NGINX_ROLLBACK_DONE=1/.test(merged);
  const retestOk = /VPN_MANAGER_NGINX_RETEST_OK=1/.test(merged);
  if (res.code === 0 && /VPN_MANAGER_NGINX_OK=1|VPN_MANAGER_NGINX_NOOP=1/.test(merged)) {
    return { nginxConfigured: true, rolledBack: false, rollbackRetestOk: true };
  }
  if (res.code === 3) {
    const backupErr =
      res.stderr.trim() ||
      "nginx backup failed before writing; no nginx files were modified";
    return {
      nginxConfigured: false,
      nginxError: backupErr,
      rolledBack: false,
      rollbackRetestOk: true,
    };
  }
  const errLines = res.stderr.trim() || res.stdout.trim();
  const failedPathMatch = errLines.match(/in\s+(\S+\.conf[^\s:]*)/);
  return {
    nginxConfigured: false,
    nginxError: errLines || (res.code === 2 ? "nginx is not installed" : `nginx apply exited ${res.code}`),
    rolledBack,
    rollbackRetestOk: retestOk,
    failedPath: failedPathMatch?.[1],
  };
}

export function formatMgmtNginxPromotionWarning(outcome: NginxApplyOutcome): string {
  const err = outcome.nginxError ?? "mgmt CDN nginx apply failed";
  const backupOnlyAbort =
    !outcome.rolledBack &&
    (outcome.nginxError?.includes("no nginx files were modified") ?? false);
  const rollbackNote = backupOnlyAbort
    ? ""
    : outcome.rolledBack
      ? outcome.rollbackRetestOk
        ? " Changes were rolled back; nginx -t passes again on the previous config."
        : " Changes were rolled back, but nginx -t still reports errors — inspect nginx manually."
      : " Rollback may not have completed.";
  const pathNote = outcome.failedPath ? ` Affected file: ${outcome.failedPath}.` : "";
  return `Panel promotion: CDN management-tunnel nginx apply failed (${err}).${rollbackNote}${pathNote}`;
}