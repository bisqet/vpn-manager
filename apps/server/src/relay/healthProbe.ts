import {
  formatRelayApplyPhaseError,
  type RelayApplyErrorRedactionContext,
} from "./relayApplyErrors";
import type { BackboneStack, RelayHealthSnapshot } from "./types";
import { BACKBONE_WATCH_DEFAULTS } from "./backboneWatch";
import {
  BACKBONE_ACTIVE_TIER_PATH,
  XRAY_BACKBONE_CONFIG_PATH,
  XRAY_BACKBONE_EXIT_LEGACY_CONFIG_PATH,
  XRAY_BACKBONE_EXIT_SYSTEMD_UNIT,
} from "./xrayTieredBackbone/constants";
import { RELAY_ETC_DIR } from "./defaults";
import { backboneLayout } from "./relayBackboneLayout";
import type { RelayRenderContext } from "./relayRenderContext";

export type ParsedHealthProbe = {
  backboneActive: BackboneStack | null;
  backboneV4Healthy: boolean | null;
  backboneV6Healthy: boolean | null;
  detail: string | null;
};

/** Parse stdout from `buildExitHealthProbeScript()`. */
export function parseExitHealthProbeOutput(stdout: string): ParsedHealthProbe {
  const lines = stdout.trim().split("\n");
  const kv: Record<string, string> = {};
  for (const line of lines) {
    const m = line.match(/^([A-Z0-9_]+)=(.+)$/);
    if (m) kv[m[1]!] = m[2]!.trim();
  }
  const active = kv.BACKBONE === "v4" || kv.BACKBONE === "v6" ? kv.BACKBONE : null;
  const parseBool = (k: string): boolean | null => {
    if (kv[k] === "1") return true;
    if (kv[k] === "0") return false;
    return null;
  };
  const detail = kv.DETAIL?.length ? kv.DETAIL : null;
  return {
    backboneActive: active,
    backboneV4Healthy: parseBool("V4_OK"),
    backboneV6Healthy: parseBool("V6_OK"),
    detail,
  };
}

/** True when exit probe detail reports Xray tiered backbone (no rathole control-port probes). */
export function healthDetailUsesTieredBackbone(detail: string | null | undefined): boolean {
  return /(?:^|[\s;])tiered=1(?:$|[\s;])/.test(detail ?? "");
}

export function mergeHealthSnapshot(
  exit: ParsedHealthProbe,
  entryDetail: string | null,
  checkedAt: string,
): RelayHealthSnapshot {
  const parts = [entryDetail, exit.detail].filter(Boolean);
  return {
    backboneActive: exit.backboneActive,
    backboneV4Healthy: exit.backboneV4Healthy,
    backboneV6Healthy: exit.backboneV6Healthy,
    lastCheckedAt: checkedAt,
    detail: parts.length ? parts.join("; ") : null,
  };
}

export type ExitHealthProbeOpts = {
  entryIpv4: string;
  entryIpv6?: string;
  controlPort: number;
  /** When true, remote is known to use Xray tiered backbone (apply health gate). */
  xrayTieredBackbone?: boolean;
  renderCtx?: RelayRenderContext;
};

/** Bash fragment: sets shell var `tiered_exit` to 0 or 1. */
export function buildExitTieredDetectionShell(renderCtx?: RelayRenderContext): string {
  if (renderCtx) {
    const layout = backboneLayout(renderCtx);
    const unit = layout.xrayExitUnit;
    const cfg = layout.xrayExitConfigPath;
    return `tiered_exit=0
if [ -f ${cfg} ] || systemctl list-unit-files ${unit} 2>/dev/null | grep -qE '^[^[:space:]]+'; then
  tiered_exit=1
fi`;
  }
  return `tiered_exit=0
if [ -f ${XRAY_BACKBONE_CONFIG_PATH} ] || [ -f ${XRAY_BACKBONE_EXIT_LEGACY_CONFIG_PATH} ]; then
  tiered_exit=1
elif systemctl list-unit-files ${XRAY_BACKBONE_EXIT_SYSTEMD_UNIT} 2>/dev/null | grep -qE '^[^[:space:]]+'; then
  tiered_exit=1
fi`;
}

export function buildExitHealthProbeScript(opts?: ExitHealthProbeOpts): string {
  const entryIpv4 = opts?.entryIpv4 ?? "ENTRY_IPV4";
  const entryIpv6 = opts?.entryIpv6 ?? "";
  const port = opts?.controlPort ?? 24680;
  const forceTiered = opts?.xrayTieredBackbone === true;
  const renderCtx = opts?.renderCtx;
  const { probeSuccessMin, probeTimeoutSec } = BACKBONE_WATCH_DEFAULTS;
  const tieredBlock = forceTiered
    ? "tiered_exit=1"
    : buildExitTieredDetectionShell(renderCtx);
  const exitBackboneUnit = renderCtx
    ? backboneLayout(renderCtx).xrayExitUnit
    : XRAY_BACKBONE_EXIT_SYSTEMD_UNIT;
  const activeTierPath = renderCtx
    ? `${backboneLayout(renderCtx).exitEtc}/backbone.active-tier`
    : BACKBONE_ACTIVE_TIER_PATH;
  return `set -euo pipefail
RELAY=${RELAY_ETC_DIR}
RU4='${entryIpv4}'
RU6='${entryIpv6}'
PORT=${port}
cur=v6
[ -f "$RELAY/backbone.active" ] && cur=$(cat "$RELAY/backbone.active" | tr -d '[:space:]')
probe_stack() {
  local stack=$1 host=$RU4
  [ "$stack" = v6 ] && host=$RU6
  [ -z "$host" ] && return 1
  local ok=0 pids=() p
  for i in 1 2 3; do timeout ${probeTimeoutSec} bash -c "echo >/dev/tcp/$host/$PORT" 2>/dev/null & pids+=($!); done
  for p in "\${pids[@]}"; do wait $p && ok=$((ok+1)); done
  [ $ok -ge ${probeSuccessMin} ]
}
relay_ok=0
fast_ok=0
${tieredBlock}
v6_ok=0
v4_ok=0
if [ "$tiered_exit" != 1 ]; then
  probe_stack v6 && v6_ok=1 || true
  probe_stack v4 && v4_ok=1 || true
else
  v6_ok=
  v4_ok=
fi
if [ "$tiered_exit" = 1 ]; then
  systemctl is-active --quiet ${exitBackboneUnit} && relay_ok=1 || true
  [ -f ${activeTierPath} ] && cur=$(cat ${activeTierPath} | tr -d '[:space:]')
  fast_ok=1
else
  systemctl is-active --quiet vpn-relay.service && relay_ok=1 || true
  fast_ok=1
fi
echo BACKBONE=$cur
echo V6_OK=\${v6_ok:-}
echo V4_OK=\${v4_ok:-}
probe_v6=\${v6_ok:-na}
probe_v4=\${v4_ok:-na}
echo DETAIL=relay:$relay_ok fast:$fast_ok probes:v6=$probe_v6,v4=$probe_v4 tiered=$tiered_exit
`;
}

/** Throws when post-apply DB health snapshot should block marking the pair applied. */
function healthProbeFailure(
  side: "entry" | "exit",
  profileLabel: string,
  detail: string,
  redaction?: RelayApplyErrorRedactionContext,
): Error {
  return new Error(
    formatRelayApplyPhaseError({
      side,
      profileLabel,
      phaseTitle: "Post-apply health probe",
      stdout: detail,
      stderr: "",
      exitCode: 1,
      redaction,
    }),
  );
}

export function assertRelayApplyHealthOrThrow(
  snapshot: RelayHealthSnapshot,
  opts?: {
    xrayTieredBackbone?: boolean;
    entryLabel?: string;
    exitLabel?: string;
    redaction?: RelayApplyErrorRedactionContext;
  },
): void {
  if (process.env.RELAY_E2E_LOCAL_XRAY === "1") return;
  const detail = snapshot.detail ?? "";
  const entryLabel = opts?.entryLabel?.trim() || "entry";
  const exitLabel = opts?.exitLabel?.trim() || "exit";
  if (/entry_relay:0/.test(detail)) {
    throw healthProbeFailure("entry", entryLabel, detail, opts?.redaction);
  }
  if (/(?:^|; )relay:0/.test(detail)) {
    throw healthProbeFailure("exit", exitLabel, detail, opts?.redaction);
  }
  const tiered =
    opts?.xrayTieredBackbone === true || healthDetailUsesTieredBackbone(detail);
  if (tiered) return;
  const active = snapshot.backboneActive;
  if (active === "v6" && snapshot.backboneV6Healthy === false) {
    throw healthProbeFailure("exit", exitLabel, detail || "v6 backbone unhealthy", opts?.redaction);
  }
  if (active === "v4" && snapshot.backboneV4Healthy === false) {
    throw healthProbeFailure("exit", exitLabel, detail || "v4 backbone unhealthy", opts?.redaction);
  }
}

export type RelayApplyHealthGateOpts = ExitHealthProbeOpts;

/** Fails the shell when backbone or core units are unhealthy after apply restarts. */
export function buildRelayApplyHealthGateScript(
  side: "entry" | "exit",
  opts?: RelayApplyHealthGateOpts,
): string {
  if (side === "entry") {
    const layout = opts?.renderCtx ? backboneLayout(opts.renderCtx) : null;
    const entryProbe = buildEntryHealthProbeScript(opts?.renderCtx);
    const tieredCfg = layout?.xrayConfigPath ?? XRAY_BACKBONE_CONFIG_PATH;
    const backboneUnit = layout?.backboneUnit ?? "vpn-backbone.service";
    const fallbackUnit = opts?.renderCtx?.entry.systemd.entryRelay ?? "vpn-relay.service";
    return `set -euo pipefail
probe=$(${entryProbe})
echo "$probe"
if ! echo "$probe" | grep -q 'entry_relay:1'; then
  if [ -f ${tieredCfg} ]; then
    journalctl -u ${backboneUnit} --no-pager -n 15 -o cat >&2 || true
  else
    journalctl -u ${fallbackUnit} --no-pager -n 15 -o cat >&2 || true
  fi
  echo "entry relay unhealthy" >&2
  exit 1
fi
`;
  }
  const entryIpv4 = opts?.entryIpv4 ?? "ENTRY_IPV4";
  const entryIpv6 = opts?.entryIpv6 ?? "";
  const controlPort = opts?.controlPort ?? 24680;
  const xrayTiered = opts?.xrayTieredBackbone === true;
  const probeScript = buildExitHealthProbeScript({
    entryIpv4,
    entryIpv6,
    controlPort,
    xrayTieredBackbone: xrayTiered,
    renderCtx: opts?.renderCtx,
  });
  const exitTieredUnit = opts?.renderCtx
    ? backboneLayout(opts.renderCtx).xrayExitUnit
    : XRAY_BACKBONE_EXIT_SYSTEMD_UNIT;
  if (xrayTiered) {
    return `set -euo pipefail
probe=$(${probeScript})
echo "$probe"
if ! echo "$probe" | grep -q 'relay:1'; then
  journalctl -u ${exitTieredUnit} --no-pager -n 15 -o cat >&2 || true
  echo "exit relay unhealthy" >&2
  exit 1
fi
echo "$probe" | grep -q 'tiered=1' || {
  journalctl -u ${exitTieredUnit} --no-pager -n 15 -o cat >&2 || true
  echo "exit tiered backbone detection failed" >&2
  exit 1
}
`;
  }
  const exitRelayUnit = opts?.renderCtx?.exit.systemd.exitRelay ?? "vpn-relay.service";
  return `set -euo pipefail
probe=$(${probeScript})
echo "$probe"
log_exit_journal() {
  journalctl -u ${exitRelayUnit} --no-pager -n 15 -o cat >&2 || true
}
cur=$(echo "$probe" | awk -F= '/^BACKBONE=/{print $2; exit}')
[ "$cur" = v4 ] || [ "$cur" = v6 ] || { log_exit_journal; echo "missing BACKBONE" >&2; exit 1; }
echo "$probe" | grep -q 'relay:1' || { log_exit_journal; echo "exit relay unhealthy" >&2; exit 1; }
if [ "$cur" = v6 ]; then
  echo "$probe" | grep -q 'V6_OK=1' || { log_exit_journal; echo "v6 backbone probe failed" >&2; exit 1; }
else
  echo "$probe" | grep -q 'V4_OK=1' || { log_exit_journal; echo "v4 backbone probe failed" >&2; exit 1; }
fi
`;
}

export function buildEntryHealthProbeScript(renderCtx?: RelayRenderContext): string {
  if (renderCtx) {
    const layout = backboneLayout(renderCtx);
    return `set -euo pipefail
relay_ok=0
if [ -f ${layout.xrayConfigPath} ]; then
  systemctl is-active --quiet ${layout.backboneUnit} && relay_ok=1 || true
else
  systemctl is-active --quiet ${renderCtx.entry.systemd.entryRelay} && relay_ok=1 || true
fi
echo DETAIL=entry_relay:$relay_ok
`;
  }
  return `set -euo pipefail
relay_ok=0
if [ -f ${XRAY_BACKBONE_CONFIG_PATH} ]; then
  systemctl is-active --quiet vpn-backbone.service && relay_ok=1 || true
else
  systemctl is-active --quiet vpn-relay.service && relay_ok=1 || true
fi
echo DETAIL=entry_relay:$relay_ok
`;
}