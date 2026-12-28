import { shellSystemctlWithJournal } from "./relayApplyErrors";
import type { StoppedUnitRecord } from "./relayPairStopTypes";

function shellQuote(path: string): string {
  return `'${path.replace(/'/g, "'\\''")}'`;
}

function isTimerOrWatchdog(unit: string): boolean {
  const lower = unit.toLowerCase();
  if (lower.endsWith(".timer")) return true;
  if (lower.includes("watchdog")) return true;
  if (lower.includes("backbone-watch") && !lower.endsWith(".service")) return true;
  return lower.endsWith("watch.timer");
}

export function partitionUnitsForStop(units: string[]): {
  timersAndWatchdogs: string[];
  services: string[];
} {
  const timersAndWatchdogs: string[] = [];
  const services: string[] = [];
  for (const unit of units) {
    if (isTimerOrWatchdog(unit)) timersAndWatchdogs.push(unit);
    else services.push(unit);
  }
  return { timersAndWatchdogs, services };
}

export function partitionUnitsForStart(units: string[]): {
  timersAndWatchdogs: string[];
  services: string[];
} {
  return partitionUnitsForStop(units);
}

export function buildRecordUnitStatesScript(units: string[]): string {
  const quoted = units.map(shellQuote).join(" ");
  return `set -euo pipefail
out=""
for u in ${quoted}; do
  if ! systemctl list-unit-files "$u" 2>/dev/null | grep -qE '^[^[:space:]]'; then
    continue
  fi
  enabled=$(systemctl is-enabled "$u" 2>/dev/null | head -n 1 || echo "disabled")
  active=$(systemctl is-active "$u" 2>/dev/null | head -n 1 || echo "inactive")
  case "$enabled" in
    enabled|disabled|static|masked|not-found|indirect) ;;
    *) enabled="disabled" ;;
  esac
  case "$active" in
    active|inactive|failed|activating|deactivating) ;;
    *) active="inactive" ;;
  esac
  line="$u|$( [ "$enabled" = "enabled" ] || [ "$enabled" = "static" ] && echo 1 || echo 0 )|$( [ "$active" = "active" ] || [ "$active" = "activating" ] && echo 1 || echo 0 )"
  out="$out$line\\n"
done
printf "%b" "$out"
`;
}

export function parseRecordedUnitStates(stdout: string): StoppedUnitRecord[] {
  const records: StoppedUnitRecord[] = [];
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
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
  const { timersAndWatchdogs, services } = partitionUnitsForStop(units);
  const stopOne = (unit: string) => {
    const q = shellQuote(unit);
    return `if systemctl list-unit-files ${q} 2>/dev/null | grep -qE '^[^[:space:]]'; then
  systemctl disable --now ${q} 2>/dev/null || systemctl stop ${q} 2>/dev/null || true
  systemctl reset-failed ${q} 2>/dev/null || true
fi
`;
  };
  let script = "set -euo pipefail\n";
  for (const u of timersAndWatchdogs) script += stopOne(u);
  for (const u of services) script += stopOne(u);
  script += `for u in ${units.map(shellQuote).join(" ")}; do
  state=$(systemctl is-active "$u" 2>/dev/null | head -n 1 || echo "inactive")
  if [ "$state" = "active" ] || [ "$state" = "activating" ]; then
    echo "unit still active: $u" >&2
    exit 1
  fi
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
  const { timersAndWatchdogs, services } = partitionUnitsForStart(units);
  const byUnit = new Map(records.map((r) => [r.unit, r]));
  const lines: string[] = ["set -euo pipefail"];
  const startRecord = (unit: string) => {
    const rec = byUnit.get(unit);
    if (!rec) return "";
    const q = shellQuote(unit);
    let block = `if systemctl list-unit-files ${q} 2>/dev/null | grep -qE '^[^[:space:]]'; then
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
  for (const u of timersAndWatchdogs) lines.push(startRecord(u));
  return `${lines.join("\n")}\n`;
}

export function buildCdnMarkerWriteScript(markerPath: string): string {
  const q = shellQuote(markerPath);
  return `set -euo pipefail
mkdir -p "$(dirname ${q})"
: > ${q}
`;
}

export function buildCdnMarkerRemoveScript(markerPath: string): string {
  const q = shellQuote(markerPath);
  return `set -euo pipefail
rm -f ${q}
`;
}