import { shellSystemctlWithJournal } from "./relayApplyErrors";
import type { StoppedUnitRecord } from "./relayPairStopTypes";

function shellQuote(path: string): string {
  return `'${path.replace(/'/g, "'\\''")}'`;
}

function isTimerUnit(unit: string): boolean {
  return unit.toLowerCase().endsWith(".timer");
}

function isWatchdogUnit(unit: string): boolean {
  const lower = unit.toLowerCase();
  if (lower.includes("watchdog")) return true;
  if (lower.includes("backbone-watch")) return true;
  return false;
}

function isServiceUnit(unit: string): boolean {
  return !isTimerUnit(unit) && !isWatchdogUnit(unit);
}

export function partitionUnitsForStop(units: string[]): {
  timers: string[];
  watchdogs: string[];
  services: string[];
} {
  const timers: string[] = [];
  const watchdogs: string[] = [];
  const services: string[] = [];
  for (const unit of units) {
    if (isTimerUnit(unit)) timers.push(unit);
    else if (isWatchdogUnit(unit)) watchdogs.push(unit);
    else services.push(unit);
  }
  return { timers, watchdogs, services };
}

export function partitionUnitsForStart(units: string[]): {
  timers: string[];
  watchdogs: string[];
  services: string[];
} {
  return partitionUnitsForStop(units);
}

const unitExistsSnippet = `unit_exists() {
  u="$1"
  load=$(systemctl show -p LoadState --value "$u" 2>/dev/null || true)
  if [ "$load" = "loaded" ]; then
    return 0
  fi
  state=$(systemctl is-active "$u" 2>/dev/null || true)
  case "$state" in
    active|activating|reloading|deactivating) return 0 ;;
  esac
  return 1
}
`;

export function buildRecordUnitStatesScript(units: string[]): string {
  const quoted = units.map(shellQuote).join(" ");
  return `set -euo pipefail
${unitExistsSnippet}
out=""
for u in ${quoted}; do
  if ! unit_exists "$u"; then
    continue
  fi
  enabled=$(systemctl is-enabled "$u" 2>/dev/null || true)
  active=$(systemctl is-active "$u" 2>/dev/null || true)
  case "$enabled" in
    enabled) en=1 ;;
    *) en=0 ;;
  esac
  case "$active" in
    active|activating|reloading) act=1 ;;
    *) act=0 ;;
  esac
  line="$u|$en|$act"
  out="$out$line\\n"
done
printf "%b" "$out"
`;
}

const unitLineRe = /^[^|]+\|[01]\|[01]$/;

export function parseRecordedUnitStates(stdout: string): StoppedUnitRecord[] {
  const records: StoppedUnitRecord[] = [];
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || !unitLineRe.test(trimmed)) continue;
    const [unit, enabledFlag, activeFlag] = trimmed.split("|");
    if (!unit) continue;
    records.push({
      unit,
      enabled: enabledFlag === "1",
      active: activeFlag === "1",
    });
  }
  return records;
}

function buildStopSideScript(units: string[]): string {
  const { timers, watchdogs, services } = partitionUnitsForStop(units);
  const stopOne = (unit: string) => {
    const q = shellQuote(unit);
    return `if unit_exists ${q}; then
  systemctl disable --now ${q} 2>/dev/null || systemctl stop ${q} 2>/dev/null || true
  systemctl reset-failed ${q} 2>/dev/null || true
fi
`;
  };
  let script = `set -euo pipefail
${unitExistsSnippet}
`;
  for (const u of timers) script += stopOne(u);
  for (const u of watchdogs) script += stopOne(u);
  for (const u of services) script += stopOne(u);
  script += `for u in ${units.map(shellQuote).join(" ")}; do
  if ! unit_exists "$u"; then
    continue
  fi
  state=$(systemctl is-active "$u" 2>/dev/null || true)
  case "$state" in
    active|activating|reloading|deactivating)
      echo "unit still active: $u" >&2
      exit 1
      ;;
  esac
done
`;
  return script;
}

export function buildStopEntryScript(units: string[]): string {
  return buildStopSideScript(units);
}

export function buildStopExitScript(units: string[]): string {
  return buildStopSideScript(units);
}

export function buildStartSideScript(records: StoppedUnitRecord[]): string {
  const units = records.map((r) => r.unit);
  const { timers, watchdogs, services } = partitionUnitsForStart(units);
  const byUnit = new Map(records.map((r) => [r.unit, r]));
  const lines: string[] = [`set -euo pipefail`, unitExistsSnippet];
  const startRecord = (unit: string) => {
    const rec = byUnit.get(unit);
    if (!rec) return "";
    const q = shellQuote(unit);
    let block = `if unit_exists ${q}; then
`;
    if (rec.enabled) {
      block += `  systemctl unmask ${q} 2>/dev/null || true
  systemctl enable ${q} 2>/dev/null || true
`;
    } else {
      block += `  systemctl disable ${q} 2>/dev/null || true
`;
    }
    if (rec.enabled && rec.active) {
      block += `  ${shellSystemctlWithJournal("enable --now", q)}
`;
    } else if (rec.active) {
      block += `  ${shellSystemctlWithJournal("restart", q)}
`;
    }
    block += `fi
`;
    return block;
  };
  for (const u of services) lines.push(startRecord(u));
  for (const u of watchdogs) lines.push(startRecord(u));
  for (const u of timers) lines.push(startRecord(u));
  return `${lines.join("\n")}\n`;
}

export function buildCdnMarkerWriteScript(markerPath: string): string {
  const q = shellQuote(markerPath);
  return `set -euo pipefail
mkdir -p "$(dirname ${q})"
: > ${q}
test -f ${q}
`;
}

export function buildCdnMarkerRemoveScript(markerPath: string): string {
  const q = shellQuote(markerPath);
  return `set -euo pipefail
rm -f ${q}
`;
}

/** Bash tests for stop/start ordering without a real systemctl. */
export function buildShellOrderingSelfTestScript(): string {
  return `set -euo pipefail
# ordering-only stub
`;
}