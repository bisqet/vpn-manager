/**
 * Host network self-heal: render idempotent installer + periodic check scripts for ifupdown hosts.
 */

export const HOST_NETHEAL_INSTALLER_VERSION = 1;

const CHECK_SCRIPT_PATH = "/usr/local/sbin/vpn-manager-netheal";
const SERVICE_PATH = "/etc/systemd/system/vpn-manager-netheal.service";
const TIMER_PATH = "/etc/systemd/system/vpn-manager-netheal.timer";

export type PatchInterfacesResult = {
  content: string;
  changed: boolean;
  interfaces: string[];
};

/** Pure TS patcher — mirrors the python/bash logic used on the remote host. */
export function patchInterfacesAllowHotplug(content: string): PatchInterfacesResult {
  const hadTrailingNl = content.endsWith("\n");
  const lines = content.split("\n");
  const allowPresent = new Set<string>();
  for (const line of lines) {
    const m = line.match(/^\s*allow-hotplug\s+(\S+)/);
    if (m) allowPresent.add(m[1]!);
  }

  const out: string[] = [];
  let changed = false;
  const touched = new Set<string>();

  for (const line of lines) {
    out.push(line);
    const autoMatch = line.match(/^\s*auto\s+(\S+)/);
    if (!autoMatch) continue;
    const iface = autoMatch[1]!;
    if (iface === "lo") continue;
    if (allowPresent.has(iface)) continue;
    const indent = line.match(/^(\s*)/)?.[1] ?? "";
    out.push(`${indent}allow-hotplug ${iface}`);
    allowPresent.add(iface);
    touched.add(iface);
    changed = true;
  }

  let joined = out.join("\n");
  if (hadTrailingNl && !joined.endsWith("\n")) joined += "\n";
  if (!hadTrailingNl && joined.endsWith("\n") && content.length > 0) joined = joined.slice(0, -1);
  return { content: joined, changed, interfaces: [...touched].sort() };
}

/** Embedded python used by installer and bash integration tests. */
export const INTERFACES_PATCH_PYTHON = `import re, sys
src, dst = sys.argv[1], sys.argv[2]
with open(src, "r", encoding="utf-8") as fh:
    raw = fh.read()
ends_nl = raw.endswith("\\n") or raw == ""
lines = raw.split("\\n")
allow = set()
for line in lines:
    m = re.match(r"^\\s*allow-hotplug\\s+(\\S+)", line)
    if m:
        allow.add(m.group(1))
out = []
changed = False
touched = []
for line in lines:
    out.append(line)
    m = re.match(r"^\\s*auto\\s+(\\S+)", line)
    if not m:
        continue
    iface = m.group(1)
    if iface == "lo":
        continue
    if iface in allow:
        continue
    indent = re.match(r"^(\\s*)", line).group(1)
    out.append(f"{indent}allow-hotplug {iface}")
    allow.add(iface)
    touched.append(iface)
    changed = True
joined = "\\n".join(out)
if ends_nl and not joined.endswith("\\n"):
    joined += "\\n"
elif not ends_nl and joined.endswith("\\n") and raw:
    joined = joined[:-1]
with open(dst, "w", encoding="utf-8") as fh:
    fh.write(joined)
if changed:
    with open(dst + ".meta", "w", encoding="utf-8") as mf:
        mf.write(",".join(sorted(touched)))`;

/** Standalone bash snippet: patch one interfaces file; prints touched IFACES to stdout meta file path in $2.meta */
export function renderInterfacesPatchShellFragment(): string {
  return `patch_interfaces_allow_hotplug_file() {
  local src="$1"
  local tmp meta touched
  [ -f "$src" ] || return 0
  tmp="$(mktemp)"
  meta="\${tmp}.meta"
  if ! python3 - "$src" "$tmp" <<'PY'
${INTERFACES_PATCH_PYTHON}
PY
  then
    rm -f "$tmp" "$meta"
    return 1
  fi
  if [ ! -f "$meta" ]; then
    rm -f "$tmp"
    return 0
  fi
  touched="$(cat "$meta")"
  rm -f "$meta"
  backup_dir="\${VPN_MANAGER_NETHEAL_BACKUP_DIR:-/var/lib/vpn-manager/netheal-interfaces-backups}"
  mkdir -p "$backup_dir"
  backup="$backup_dir/$(basename "$src").vpn-manager.bak.$(date +%s)"
  cp -a "$src" "$backup"
  chmod --reference="$src" "$tmp" 2>/dev/null || chmod "$(stat -c '%a' "$src")" "$tmp"
  chown --reference="$src" "$tmp" 2>/dev/null || chown "$(stat -c '%U:%G' "$src")" "$tmp"
  mv "$tmp" "$src"
  if ! ifquery --list >/dev/null 2>&1; then
    echo "netheal: ifquery --list failed after editing $src; restoring backup" >&2
    cp -a "$backup" "$src"
    return 1
  fi
  echo "$touched"
  return 0
}

should_patch_interfaces_file() {
  local base="$1"
  case "$base" in
    *.vpn-manager.bak.*|*.dpkg-*|*.dpkg-old|*.dpkg-dist|*.dpkg-bak|*.dpkg-new|*.ucf-*|*.save|*.orig|*.rej|*~|*.bak|*.old)
      return 1
      ;;
  esac
  case "$base" in
    .*) return 1 ;;
  esac
  return 0
}`;
}

export function renderHostNethealCheckScript(): string {
  return `#!/bin/bash
set -euo pipefail
RATE_LIMIT_SEC=120

if ! command -v ifquery >/dev/null 2>&1; then
  exit 0
fi

while read -r iface; do
  [ -n "$iface" ] || continue
  [ "$iface" = "lo" ] && continue
  if [ ! -e "/sys/class/net/$iface" ]; then
    continue
  fi

  ifquery_out="$(ifquery "$iface" 2>/dev/null || true)"
  configured_ip=""
  has_gateway=0
  if [ -n "$ifquery_out" ]; then
    configured_ip="$(printf '%s\\n' "$ifquery_out" | awk -F': ' '/^[[:space:]]*address[[:space:]]*:/{print $2; exit}' | cut -d/ -f1)"
    if printf '%s\\n' "$ifquery_out" | grep -qE '^[[:space:]]*gateway[[:space:]]*:'; then
      has_gateway=1
    fi
  fi

  operstate="$(cat "/sys/class/net/$iface/operstate" 2>/dev/null || echo down)"
  unhealthy=0
  if [ "$operstate" = "down" ]; then
    unhealthy=1
  fi
  if [ -n "$configured_ip" ]; then
    if ! ip -4 -o addr show dev "$iface" 2>/dev/null | awk '{print $4}' | cut -d/ -f1 | grep -qx "$configured_ip"; then
      unhealthy=1
    fi
  fi
  if [ "$has_gateway" -eq 1 ]; then
    if ! ip -4 route show default 2>/dev/null | grep -q .; then
      unhealthy=1
    fi
  fi

  [ "$unhealthy" -eq 0 ] && continue

  stamp_file="/run/vpn-manager-netheal.$iface.last"
  now="$(date +%s)"
  if [ -f "$stamp_file" ]; then
    last="$(cat "$stamp_file" 2>/dev/null || echo 0)"
    if [ "$((now - last))" -lt "$RATE_LIMIT_SEC" ]; then
      continue
    fi
  fi
  echo "$now" > "$stamp_file"

  logger -t vpn-manager-netheal "repairing unhealthy interface $iface (operstate=$operstate ip=\${configured_ip:-none})"
  ifdown --force "$iface" 2>/dev/null || true
  ip addr flush dev "$iface" 2>/dev/null || true
  if ifup "$iface" 2>/dev/null; then
    logger -t vpn-manager-netheal "repair finished for $iface: ok"
  else
    logger -t vpn-manager-netheal "repair finished for $iface: ifup failed"
  fi
done < <(ifquery --list --allow=auto 2>/dev/null || true)
`;
}

export function renderHostNethealSystemdService(): string {
  return `[Unit]
Description=VPN Manager host network self-heal check
After=network.target

[Service]
Type=oneshot
ExecStart=/bin/bash ${CHECK_SCRIPT_PATH}
`;
}

export function renderHostNethealSystemdTimer(): string {
  return `[Unit]
Description=Periodic VPN Manager host network self-heal

[Timer]
OnBootSec=60s
OnUnitActiveSec=30s
AccuracySec=5s
Unit=vpn-manager-netheal.service

[Install]
WantedBy=timers.target
`;
}

export type HostNethealInstallerPaths = {
  interfacesMain: string;
  interfacesDir: string;
  checkScript: string;
  serviceUnit: string;
  timerUnit: string;
};

export function defaultHostNethealInstallerPaths(): HostNethealInstallerPaths {
  return {
    interfacesMain: "/etc/network/interfaces",
    interfacesDir: "/etc/network/interfaces.d",
    checkScript: CHECK_SCRIPT_PATH,
    serviceUnit: SERVICE_PATH,
    timerUnit: TIMER_PATH,
  };
}

export function renderHostNethealInstallerScript(
  paths: HostNethealInstallerPaths = defaultHostNethealInstallerPaths(),
): string {
  const patchFragment = renderInterfacesPatchShellFragment();
  const checkBody = renderHostNethealCheckScript();
  const serviceUnit = renderHostNethealSystemdService();
  const timerUnit = renderHostNethealSystemdTimer();

  return `set -euo pipefail

if [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null 2>&1; then
  exec sudo -n bash -s
fi

NETHEAL_INTERFACES_MAIN="\${VPN_MANAGER_NETHEAL_INTERFACES:-${paths.interfacesMain}}"
NETHEAL_INTERFACES_D="\${VPN_MANAGER_NETHEAL_INTERFACES_D:-${paths.interfacesDir}}"
NETHEAL_CHECK_SCRIPT="${paths.checkScript}"
NETHEAL_SERVICE="${paths.serviceUnit}"
NETHEAL_TIMER="${paths.timerUnit}"

CHANGED_IFACES_FILE=0
IFACE_ACCUM=""

${patchFragment}

maybe_patch_file() {
  local f="$1"
  local touched=""
  touched="$(patch_interfaces_allow_hotplug_file "$f")" || exit 1
  if [ -n "$touched" ]; then
    CHANGED_IFACES_FILE=1
    if [ -n "$IFACE_ACCUM" ]; then
      IFACE_ACCUM="$IFACE_ACCUM,$touched"
    else
      IFACE_ACCUM="$touched"
    fi
  fi
}

is_ifupdown=0
if [ -f "$NETHEAL_INTERFACES_MAIN" ] && systemctl is-enabled networking >/dev/null 2>&1; then
  is_ifupdown=1
fi

if [ "$is_ifupdown" -eq 1 ] && command -v ifquery >/dev/null 2>&1; then
  maybe_patch_file "$NETHEAL_INTERFACES_MAIN"
  if [ -d "$NETHEAL_INTERFACES_D" ]; then
    for f in "$NETHEAL_INTERFACES_D"/*; do
      [ -f "$f" ] || continue
      should_patch_interfaces_file "$(basename "$f")" || continue
      maybe_patch_file "$f"
    done
  fi
elif [ "$is_ifupdown" -eq 0 ]; then
  echo "netheal: non-ifupdown host, skipping interfaces edit"
  if ! command -v ifquery >/dev/null 2>&1; then
    echo "___NETHEAL___"
    echo "changedInterfacesFile=0"
    echo "interfaces="
    echo "timerActive=0"
    echo "skipped=1"
    echo "___NETHEAL_END___"
    exit 0
  fi
fi

cat >"$NETHEAL_CHECK_SCRIPT" <<'NETHEAL_CHECK_BODY'
${checkBody}NETHEAL_CHECK_BODY
chmod 0755 "$NETHEAL_CHECK_SCRIPT"

cat >"$NETHEAL_SERVICE" <<'NETHEAL_SERVICE_UNIT'
${serviceUnit}NETHEAL_SERVICE_UNIT

cat >"$NETHEAL_TIMER" <<'NETHEAL_TIMER_UNIT'
${timerUnit}NETHEAL_TIMER_UNIT

systemctl daemon-reload
systemctl enable --now vpn-manager-netheal.timer >/dev/null 2>&1

TIMER_ACTIVE=0
if systemctl is-active vpn-manager-netheal.timer >/dev/null 2>&1; then
  TIMER_ACTIVE=1
fi

echo "___NETHEAL___"
echo "changedInterfacesFile=$CHANGED_IFACES_FILE"
echo "interfaces=$IFACE_ACCUM"
echo "timerActive=$TIMER_ACTIVE"
echo "___NETHEAL_END___"
`;
}

export type ParsedHostNethealInstallResult = {
  changedInterfacesFile: boolean;
  interfaces: string[];
  timerActive: boolean;
  skipped?: boolean;
};

export function parseHostNethealInstallOutput(stdout: string): ParsedHostNethealInstallResult | null {
  const start = stdout.indexOf("___NETHEAL___");
  const end = stdout.indexOf("___NETHEAL_END___");
  if (start < 0 || end < 0 || end <= start) return null;
  const block = stdout.slice(start, end);
  const kv: Record<string, string> = {};
  for (const line of block.split("\n")) {
    const i = line.indexOf("=");
    if (i <= 0) continue;
    kv[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  const ifaceRaw = kv.interfaces ?? "";
  const interfaces = ifaceRaw
    ? [...new Set(ifaceRaw.split(",").map((s) => s.trim()).filter(Boolean))].sort()
    : [];
  return {
    changedInterfacesFile: kv.changedInterfacesFile === "1",
    interfaces,
    timerActive: kv.timerActive === "1",
    skipped: kv.skipped === "1",
  };
}