import {
  XRAY_BACKBONE_EXIT_SYSTEMD_UNIT,
  TIER2_XHTTP_INTERNAL_PORT,
  TIER2_XHTTP_TLS_PORT,
} from "../xrayTieredBackbone/constants";
import type { SshExecFn } from "../../vpn/sshExec";
import {
  buildProfileSshTarget,
  execSshWithMgmtTunnelFallback,
  resolveProfileSshEndpoint,
} from "../../vpn/mgmtTunnelTransport";
import { decryptSshCredential } from "../../vpn/sshCredential";
import type { Database } from "bun:sqlite";

export const LEGACY_EXIT_XRAY_UNIT = XRAY_BACKBONE_EXIT_SYSTEMD_UNIT;

/** Stale decoy path on some hosts; never used without resolving ExecStart. */
export const STALE_LEGACY_EXIT_XRAY_DECOY_PATH = "/etc/vpn-backbone/xray-exit.json";

export type Tier2InternalPortOwner = "legacy" | "isolated" | "foreign" | "free" | "unknown";

export type Tier2NginxProbeBaseline = {
  path: string;
  httpCode: number;
  bodyB64: string;
  headerLine: string;
};

export function legacyExitXrayBackupPath(pairId: number): string {
  return `/var/lib/vpn-manager/legacy-conversion/pair-${pairId}/legacy-exit-xray-pre-tier2-strip.json`;
}

/** Remove tier2-xhttp-in via structured edit; backup retains original bytes for restore. */
export function stripTier2InboundFromLegacyExitXrayJson(jsonText: string): string {
  const original = JSON.parse(jsonText) as { inbounds?: { tag?: string }[] };
  const inbounds = original.inbounds ?? [];
  const tier2Tags = inbounds.filter((inb) => inb.tag === "tier2-xhttp-in");
  if (tier2Tags.length === 0) {
    throw new Error("legacy exit xray config has no tier2-xhttp-in inbound to hand off");
  }
  if (tier2Tags.length > 1) {
    throw new Error(
      "legacy exit xray config has multiple tier2-xhttp-in inbounds; refusing tier2 strip",
    );
  }
  const tier2Idx = inbounds.findIndex((inb) => inb.tag === "tier2-xhttp-in");
  const tier2 = inbounds[tier2Idx]!;
  const nextInbound = inbounds.filter((inb) => inb.tag !== "tier2-xhttp-in");
  const stripped = { ...original, inbounds: nextInbound };
  const out = `${JSON.stringify(stripped, null, 2)}\n`;
  JSON.parse(out);
  const rebuilt = { ...stripped, inbounds: [...nextInbound] };
  rebuilt.inbounds.splice(tier2Idx, 0, tier2);
  if (JSON.stringify(rebuilt) !== JSON.stringify(original)) {
    throw new Error("legacy exit xray tier2 strip altered more than tier2-xhttp-in inbound");
  }
  return out;
}

export function legacyExitJsonHasTier2Inbound(jsonText: string): boolean {
  return /"tag"\s*:\s*"tier2-xhttp-in"/.test(jsonText);
}

export function parseTier2XhttpPathFromExitXrayJson(jsonText: string): string {
  const doc = JSON.parse(jsonText) as {
    inbounds?: { tag?: string; streamSettings?: { xhttpSettings?: { path?: string } } }[];
  };
  const inb = doc.inbounds?.find((i) => i.tag === "tier2-xhttp-in");
  const path = inb?.streamSettings?.xhttpSettings?.path;
  if (typeof path !== "string" || !path.startsWith("/")) {
    return "/cdn-cgi/trace";
  }
  return path;
}

export function legacyExitNonTier2ListenPorts(jsonText: string): number[] {
  const doc = JSON.parse(jsonText) as { inbounds?: { tag?: string; port?: number }[] };
  const ports: number[] = [];
  for (const inb of doc.inbounds ?? []) {
    if (inb.tag === "tier2-xhttp-in") continue;
    if (typeof inb.port === "number" && inb.port > 0) ports.push(inb.port);
  }
  return ports;
}

export function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export function parseSsListenerPid(ssLine: string): number | null {
  if (!ssLine.trim()) return null;
  const m = ssLine.match(/pid=(\d+)/);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function parseSystemdMainPid(showStdout: string): number | null {
  for (const line of showStdout.split("\n")) {
    const m = line.trim().match(/^MainPID=(\d+)$/);
    if (m) {
      const n = Number(m[1]);
      return Number.isFinite(n) && n > 0 ? n : null;
    }
  }
  return null;
}

/** Parse `-c <path>` from a systemd ExecStart line. */
export function parseExecStartConfigPath(execStart: string): string | null {
  const trimmed = execStart.trim();
  const m = trimmed.match(/(?:^|\s)-c\s+([^\s]+)/);
  if (!m) return null;
  return m[1]!.replace(/^"|"$/g, "");
}

export function classifyListenerPidOwner(opts: {
  listenerPid: number | null;
  legacyMainPid: number | null;
  isolatedMainPids: number[];
  /** When true, ss reported a listener line but no pid (owner unknown). */
  listenerLineWithoutPid?: boolean;
}): Tier2InternalPortOwner {
  const { listenerPid, legacyMainPid, isolatedMainPids, listenerLineWithoutPid } = opts;
  if (listenerLineWithoutPid && listenerPid == null) return "unknown";
  if (listenerPid == null) return "free";
  if (legacyMainPid != null && listenerPid === legacyMainPid) return "legacy";
  if (isolatedMainPids.some((p) => p === listenerPid)) return "isolated";
  return "foreign";
}

export function parseTier2PortOwnerProbe(stdout: string): Tier2InternalPortOwner {
  for (const line of stdout.split("\n")) {
    const m = line.match(/^TIER2_PORT_OWNER=(legacy|isolated|foreign|free|unknown)$/);
    if (m) return m[1] as Tier2InternalPortOwner;
  }
  return "foreign";
}

export function renderProbe12083OwnerScript(opts: {
  legacyUnit: string;
  isolatedExitUnits: string[];
}): string {
  const port = TIER2_XHTTP_INTERNAL_PORT;
  const legacyU = shellQuote(opts.legacyUnit);
  const isolatedMainPidCollect = opts.isolatedExitUnits
    .map(
      (u) => `mp=$(systemctl show -p MainPID --value ${shellQuote(u)} 2>/dev/null || true)
[ -n "$mp" ] && [ "$mp" -gt 0 ] 2>/dev/null && isolated_mains="$isolated_mains $mp"`,
    )
    .join("\n");
  return `#!/bin/bash
set -euo pipefail
PORT=${port}
line=$(ss -H -ltnp "( sport = :$PORT )" 2>/dev/null | head -n 1 || true)
echo "TIER2_SS_LINE=$line"
listener_pid=""
if [ -n "$line" ]; then
  listener_pid=$(echo "$line" | sed -n 's/.*pid=\\([0-9][0-9]*\\).*/\\1/p' | head -n 1)
fi
echo "TIER2_LISTENER_PID=$listener_pid"
legacy_main=""
legacy_main=$(systemctl show -p MainPID --value ${legacyU} 2>/dev/null || true)
echo "TIER2_LEGACY_MAINPID=$legacy_main"
isolated_mains=""
${isolatedMainPidCollect}
echo "TIER2_ISOLATED_MAINPIDS=$isolated_mains"
owner=foreign
if [ -n "$line" ] && [ -z "$listener_pid" ]; then
  owner=unknown
elif [ -z "$listener_pid" ]; then
  owner=free
else
  if [ -n "$legacy_main" ] && [ "$listener_pid" = "$legacy_main" ]; then
    owner=legacy
  else
    matched=0
    for mp in $isolated_mains; do
      if [ "$listener_pid" = "$mp" ]; then matched=1; break; fi
    done
    if [ "$matched" = 1 ]; then
      owner=isolated
    else
      cg=$(tr '\\0' ' ' < /proc/$listener_pid/cgroup 2>/dev/null || true)
      if echo "$cg" | grep -q 'vpn-backbone-xray-exit'; then
        if echo "$cg" | grep -qE 'vpn-backbone-xray-exit-[^/]+'; then
          owner=isolated
        else
          owner=legacy
        fi
      fi
    fi
  fi
fi
echo "TIER2_PORT_OWNER=$owner"
`;
}

export function renderResolveLegacyExitXrayConfigScript(legacyUnit: string): string {
  const u = shellQuote(legacyUnit);
  return `#!/bin/bash
set -euo pipefail
exec_start=$(systemctl show -p ExecStart --value ${u} 2>/dev/null || true)
if [ -z "$exec_start" ]; then
  echo "LEGACY_XRAY_CONFIG_ERR=ExecStart missing for ${legacyUnit}" >&2
  exit 1
fi
cfg=""
cfg=$(echo "$exec_start" | sed -n 's/.* -c \\([^ ]*\\).*/\\1/p' | head -n 1)
cfg=$(echo "$cfg" | sed 's/^"//;s/"$//')
if [ -z "$cfg" ] || [ ! -f "$cfg" ]; then
  echo "LEGACY_XRAY_CONFIG_ERR=cannot resolve -c path from ExecStart" >&2
  exit 1
fi
echo "LEGACY_XRAY_CONFIG_PATH=$cfg"
if ! grep -q '"tag"[[:space:]]*:[[:space:]]*"tier2-xhttp-in"' "$cfg" 2>/dev/null; then
  if ! grep -q 'tier2-xhttp-in' "$cfg"; then
    echo "LEGACY_XRAY_CONFIG_ERR=no tier2-xhttp-in inbound in $cfg" >&2
    exit 1
  fi
fi
`;
}

export function parseResolvedLegacyExitConfigPath(stdout: string): string {
  for (const line of stdout.split("\n")) {
    const m = line.match(/^LEGACY_XRAY_CONFIG_PATH=(.+)$/);
    if (m) return m[1]!.trim();
  }
  throw new Error("legacy exit xray config path not resolved from unit ExecStart");
}

export function renderLegacyExitStripTier2Script(opts: {
  pairId: number;
  legacyUnit: string;
  strippedJson: string;
  configPath: string;
}): string {
  const backup = legacyExitXrayBackupPath(opts.pairId);
  const bq = shellQuote(backup);
  const cq = shellQuote(opts.configPath);
  const u = shellQuote(opts.legacyUnit);
  return `#!/bin/bash
set -euo pipefail
cfg=${cq}
backup=${bq}
mkdir -p "$(dirname "$backup")"
exec_start=$(systemctl show -p ExecStart --value ${u} 2>/dev/null || true)
resolved=$(echo "$exec_start" | sed -n 's/.* -c \\([^ ]*\\).*/\\1/p' | head -n 1 | sed 's/^"//;s/"$//')
if [ "$resolved" != "$cfg" ]; then
  echo "legacy xray config path drifted (unit points at $resolved, expected $cfg)" >&2
  exit 1
fi
if [ ! -f "$cfg" ]; then
  echo "legacy exit xray config missing: $cfg" >&2
  exit 1
fi
if [ ! -f "$backup" ]; then
  cp -a "$cfg" "$backup"
fi
mode=$(stat -c '%a' "$cfg")
owner=$(stat -c '%u:%g' "$cfg")
dir=$(dirname "$cfg")
tmp=$(mktemp "$dir/.xray-tier2-strip.XXXXXX.json")
trap 'rm -f "$tmp"' EXIT
cat > "$tmp" <<'XRAY_EXIT_CFG'
${opts.strippedJson}XRAY_EXIT_CFG
if command -v xray >/dev/null 2>&1; then
  if ! xray run -test -c "$tmp" >/dev/null 2>&1; then
    echo "xray run -test rejected stripped legacy exit config" >&2
    exit 1
  fi
fi
chmod "$mode" "$tmp"
chown "$owner" "$tmp"
mv -f "$tmp" "$cfg"
trap - EXIT
systemctl restart ${u}
sleep 1
`;
}

export function renderRestartLegacyExitXrayScript(legacyUnit: string): string {
  const u = shellQuote(legacyUnit);
  return `#!/bin/bash
set -euo pipefail
systemctl restart ${u}
sleep 1
`;
}

export function renderStopIsolatedExitForTier2Script(isolatedExitUnits: string[]): string {
  const quoted = isolatedExitUnits.map((u) => shellQuote(u)).join(" ");
  const port = TIER2_XHTTP_INTERNAL_PORT;
  return `#!/bin/bash
set -euo pipefail
stop_failed=0
for u in ${quoted}; do
  systemctl stop "$u" || { stop_rc=$?; echo "systemctl stop $u failed with $stop_rc" >&2; stop_failed=1; }
  systemctl disable "$u" || { disable_rc=$?; echo "systemctl disable $u failed with $disable_rc" >&2; stop_failed=1; }
done
if [ "$stop_failed" -ne 0 ]; then
  exit 1
fi
for _ in $(seq 1 30); do
  line=$(ss -H -ltnp "( sport = :${port} )" 2>/dev/null | head -n 1 || true)
  [ -z "$line" ] && break
  sleep 0.2
done
line=$(ss -H -ltnp "( sport = :${port} )" 2>/dev/null | head -n 1 || true)
if [ -n "$line" ]; then
  echo "tier2 internal port ${port} still in use after stopping isolated exit" >&2
  exit 1
fi
`;
}

function probeScriptBodyForHeredoc(probeScript: string): string {
  return probeScript.replace(/^#![^\n]*\n/, "");
}

function renderVerifyLegacyTierPortsBlock(legacyUnit: string, tierPorts: number[]): string {
  const u = shellQuote(legacyUnit);
  const portList = tierPorts.join(" ");
  return `verify_legacy_tier_ports() {
  if [ -z "${portList}" ]; then
    echo "legacy tier port list empty (handover backup unreadable or has no tier listeners)" >&2
    exit 1
  fi
  legacy_main=$(systemctl show -p MainPID --value ${u} 2>/dev/null || true)
  if [ -z "$legacy_main" ] || [ "$legacy_main" -le 0 ] 2>/dev/null; then
    echo "legacy exit MainPID unavailable for tier port verify" >&2
    exit 1
  fi
  for p in ${portList}; do
    line=$(ss -H -ltnp "( sport = :$p )" 2>/dev/null | head -n 1 || true)
    if [ -z "$line" ]; then
      echo "legacy tier listener missing on port $p after restore" >&2
      exit 1
    fi
    pid=$(echo "$line" | sed -n 's/.*pid=\\([0-9][0-9]*\\).*/\\1/p' | head -n 1)
    if [ -z "$pid" ]; then
      echo "legacy tier port $p listener has no pid (unknown owner)" >&2
      exit 1
    fi
    if [ "$pid" != "$legacy_main" ]; then
      echo "legacy tier port $p owned by pid $pid not legacy MainPID $legacy_main" >&2
      exit 1
    fi
  done
}
`;
}

/** Stop isolated exit, free :12083, restore backup, restart legacy, verify legacy owns :12083. */
export function renderHandoverReleaseAndRestoreScript(opts: {
  pairId: number;
  legacyUnit: string;
  configPath: string;
  isolatedExitUnits: string[];
  probeScript: string;
  legacyTierListenPorts: number[];
}): string {
  const backup = legacyExitXrayBackupPath(opts.pairId);
  const bq = shellQuote(backup);
  const cq = shellQuote(opts.configPath);
  const u = shellQuote(opts.legacyUnit);
  const stopBody = renderStopIsolatedExitForTier2Script(opts.isolatedExitUnits).replace(
    /^#!\/bin\/bash\nset -euo pipefail\n/,
    "",
  );
  const verifyTiers = renderVerifyLegacyTierPortsBlock(opts.legacyUnit, opts.legacyTierListenPorts);
  const probeBody = probeScriptBodyForHeredoc(opts.probeScript);
  return `#!/bin/bash
set -euo pipefail
${verifyTiers}
run_port_probe() {
  bash -s <<'PROBE_SCRIPT'
${probeBody}PROBE_SCRIPT
}
probe_out=$(mktemp)
trap 'rm -f "$probe_out"' EXIT
run_port_probe > "$probe_out"
owner=$(grep '^TIER2_PORT_OWNER=' "$probe_out" | tail -n 1 | cut -d= -f2- || true)
if [ "$owner" = "legacy" ] && [ -f ${bq} ] && cmp -s ${cq} ${bq}; then
  verify_legacy_tier_ports
  exit 0
fi
if [ "$owner" = "unknown" ]; then
  echo "tier2 internal port listener has no pid (owner=unknown); refusing restore" >&2
  exit 1
fi
if [ "$owner" = "isolated" ] || [ "$owner" = "foreign" ]; then
${stopBody}
  run_port_probe > "$probe_out"
  owner=$(grep '^TIER2_PORT_OWNER=' "$probe_out" | tail -n 1 | cut -d= -f2- || true)
fi
if [ "$owner" != "free" ] && [ "$owner" != "legacy" ]; then
  echo "tier2 internal port owner must be free or legacy before restore (owner=$owner)" >&2
  cat "$probe_out" >&2
  exit 1
fi
if [ ! -f ${bq} ]; then
  echo "legacy tier2 handover backup missing: ${backup} (refusing restore without tier2 inbound)" >&2
  exit 1
fi
cfg=${cq}
if cmp -s "$cfg" ${bq}; then
  systemctl restart ${u}
  sleep 1
else
  mode=$(stat -c '%a' "$cfg" 2>/dev/null || echo "644")
  owner_id=$(stat -c '%u:%g' "$cfg" 2>/dev/null || echo "0:0")
  dir=$(dirname "$cfg")
  tmp=$(mktemp "$dir/.xray-tier2-restore.XXXXXX.json")
  trap 'rm -f "$tmp"' EXIT
  cp -a ${bq} "$tmp"
  chmod "$mode" "$tmp"
  chown "$owner_id" "$tmp"
  mv -f "$tmp" "$cfg"
  trap - EXIT
  systemctl restart ${u}
  sleep 1
fi
run_port_probe > "$probe_out"
if ! grep -q '^TIER2_PORT_OWNER=legacy$' "$probe_out"; then
  echo "legacy exit does not own tier2 internal port after restore" >&2
  cat "$probe_out" >&2
  exit 1
fi
verify_legacy_tier_ports
`;
}

export function renderAssertLegacyExitBackupPresentScript(pairId: number): string {
  const backup = legacyExitXrayBackupPath(pairId);
  return `#!/bin/bash
set -euo pipefail
if [ ! -f ${shellQuote(backup)} ]; then
  echo "legacy tier2 handover backup missing: ${backup}" >&2
  exit 1
fi
`;
}

export function renderFinalizeTier2HandoverBackupScript(pairId: number): string {
  const backup = legacyExitXrayBackupPath(pairId);
  return `#!/bin/bash
set -euo pipefail
rm -f ${shellQuote(backup)}
`;
}

function renderTier2NginxCurlProbeBody(tlsPort: number, serverName: string, path: string): string {
  const urlPath = path.startsWith("/") ? path : `/${path}`;
  return `body_file=$(mktemp)
hdr_file=$(mktemp)
trap 'rm -f "$body_file" "$hdr_file"' EXIT
set +e
code=$(curl -k -sS -D "$hdr_file" -o "$body_file" -w '%{http_code}' --connect-timeout 8 \\
  -H "Host: ${serverName}" \\
  "https://127.0.0.1:${tlsPort}${urlPath}")
curl_rc=$?
set -e
if [ "$curl_rc" -ne 0 ] || [ -z "$code" ]; then
  echo "tier2 nginx probe: curl failed (rc=$curl_rc)" >&2
  exit 1
fi
body_b64=$(head -c 96 "$body_file" | base64 -w 0 2>/dev/null || head -c 96 "$body_file" | base64)
hdr_line=$(grep -i '^content-type:' "$hdr_file" 2>/dev/null | head -n 1 | tr -d '\\r' || true)
echo "TIER2_PROBE_CODE=$code"
echo "TIER2_PROBE_BODY_B64=$body_b64"
echo "TIER2_PROBE_HDR=$hdr_line"
`;
}

/** True when the probe response looks like nginx's own HTML error page, not xray upstream. */
export function tier2NginxProbeLooksLikeNginxErrorPage(bodyB64: string, headerLine: string): boolean {
  if (/content-type:\s*text\/html/i.test(headerLine.trim())) {
    return true;
  }
  if (!bodyB64) return false;
  try {
    const prefix = Buffer.from(bodyB64, "base64").toString("utf8");
    return /<center>nginx/i.test(prefix);
  } catch {
    return false;
  }
}

export function assertTier2NginxProbeRecordAcceptable(baseline: Tier2NginxProbeBaseline): void {
  if (baseline.httpCode === 0) {
    throw new Error("tier2 nginx record probe rejected HTTP 0 (curl error or no response)");
  }
  if (baseline.httpCode >= 500) {
    throw new Error(`tier2 nginx record probe rejected HTTP ${baseline.httpCode} (5xx)`);
  }
  if (tier2NginxProbeLooksLikeNginxErrorPage(baseline.bodyB64, baseline.headerLine)) {
    throw new Error(
      "tier2 nginx record probe rejected response that looks like an nginx error page (not xray upstream)",
    );
  }
}

function renderTier2NginxRecordRejectChecks(tlsPort: number): string {
  return `
if [ "$code" = "000" ] || [ -z "$code" ]; then
  echo "tier2 nginx probe: no TLS response on :${tlsPort}" >&2
  exit 1
fi
if [ "$code" -ge 500 ] 2>/dev/null; then
  echo "tier2 nginx probe: HTTP $code (5xx) on tier2 path" >&2
  exit 1
fi
if echo "$hdr_line" | grep -qi 'content-type:[[:space:]]*text/html'; then
  echo "tier2 nginx probe: text/html Content-Type suggests nginx error page" >&2
  exit 1
fi
if head -c 96 "$body_file" 2>/dev/null | grep -qi '<center>nginx'; then
  echo "tier2 nginx probe: body contains nginx error page marker" >&2
  exit 1
fi
`;
}

export function parseTier2NginxProbeResult(stdout: string): Tier2NginxProbeBaseline {
  let httpCode = -1;
  let bodyB64 = "";
  let headerLine = "";
  let path = "/";
  for (const line of stdout.split("\n")) {
    const codeM = line.match(/^TIER2_PROBE_CODE=(\d+)$/);
    if (codeM) httpCode = Number(codeM[1]);
    const bodyM = line.match(/^TIER2_PROBE_BODY_B64=(.*)$/);
    if (bodyM) bodyB64 = bodyM[1] ?? "";
    const hdrM = line.match(/^TIER2_PROBE_HDR=(.*)$/);
    if (hdrM) headerLine = hdrM[1] ?? "";
    const pathM = line.match(/^TIER2_PROBE_PATH=(.*)$/);
    if (pathM) {
      const raw = (pathM[1] ?? "").trim();
      path = raw.replace(/^'|'$/g, "").replace(/^"|"$/g, "");
    }
  }
  if (!Number.isFinite(httpCode) || httpCode < 0) {
    throw new Error("tier2 nginx probe produced no HTTP code");
  }
  return { path, httpCode, bodyB64, headerLine };
}

export function renderProbeTier2ThroughNginxScript(
  tlsPort: number,
  serverName: string,
  path: string,
  mode: "record" | "verify",
  baseline?: Tier2NginxProbeBaseline,
): string {
  const curlBody = renderTier2NginxCurlProbeBody(tlsPort, serverName, path);
  const baselineChecks =
    mode === "verify" && baseline
      ? `
if [ "$code" = "000" ] || [ -z "$code" ]; then
  echo "tier2 nginx probe: no TLS response on :${tlsPort}" >&2
  exit 1
fi
if [ "$code" -ge 500 ] 2>/dev/null; then
  echo "tier2 nginx probe: HTTP $code (5xx) on tier2 path" >&2
  exit 1
fi
if [ "$code" != "${baseline.httpCode}" ]; then
  echo "tier2 nginx probe: HTTP code $code does not match baseline ${baseline.httpCode}" >&2
  exit 1
fi
if [ "$body_b64" != "${baseline.bodyB64}" ]; then
  echo "tier2 nginx probe: response body prefix does not match baseline" >&2
  exit 1
fi
if [ "$hdr_line" != "${baseline.headerLine}" ]; then
  echo "tier2 nginx probe: Content-Type header does not match baseline" >&2
  exit 1
fi
`
      : renderTier2NginxRecordRejectChecks(tlsPort);
  return `#!/bin/bash
set -euo pipefail
echo "TIER2_PROBE_PATH=${shellQuote(path)}"
${curlBody}
${baselineChecks}
`;
}

export type Tier2HandoverHostContext = {
  db: Database;
  masterKey: Uint8Array;
  exitProfileId: number;
  pairId: number;
  sshExec: SshExecFn;
  legacyUnit?: string;
  isolatedExitUnits: string[];
  resolvedConfigPath?: string;
};

export async function execOnExitProfile(opts: {
  db: Database;
  masterKey: Uint8Array;
  exitProfileId: number;
  sshExec: SshExecFn;
  remoteScript: string;
  timeoutMs?: number;
}): Promise<{ code: number; stdout: string; stderr: string }> {
  const p = opts.db
    .query<
      {
        host: string;
        ssh_port: number;
        ssh_user: string;
        ssh_password_ciphertext: Uint8Array;
        ssh_password_nonce: Uint8Array;
      },
      [number]
    >(
      "SELECT host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce FROM vpn_profiles WHERE id = ?",
    )
    .get(opts.exitProfileId)!;
  const cred = await decryptSshCredential(opts.masterKey, p.ssh_password_ciphertext, p.ssh_password_nonce);
  const endpoint = await resolveProfileSshEndpoint(opts.db, opts.exitProfileId, { host: p.host, port: p.ssh_port });
  const target = buildProfileSshTarget(
    endpoint,
    { host: p.host, port: p.ssh_port, user: p.ssh_user, credential: cred },
    { timeoutMs: opts.timeoutMs ?? 120_000 },
  );
  return execSshWithMgmtTunnelFallback(opts.sshExec, target, {
    remoteScript: opts.remoteScript,
    timeoutMs: opts.timeoutMs ?? 120_000,
  });
}

export async function resolveLegacyExitXrayConfigOnHost(
  ctx: Tier2HandoverHostContext,
): Promise<string> {
  const legacyUnit = ctx.legacyUnit ?? LEGACY_EXIT_XRAY_UNIT;
  const res = await execOnExitProfile({
    ...ctx,
    remoteScript: renderResolveLegacyExitXrayConfigScript(legacyUnit),
  });
  if (res.code !== 0) {
    throw new Error((res.stderr || res.stdout || "resolve legacy xray config").trim());
  }
  return parseResolvedLegacyExitConfigPath(res.stdout);
}

export async function probe12083OwnerOnExit(ctx: Tier2HandoverHostContext): Promise<Tier2InternalPortOwner> {
  const legacyUnit = ctx.legacyUnit ?? LEGACY_EXIT_XRAY_UNIT;
  const res = await execOnExitProfile({
    ...ctx,
    remoteScript: renderProbe12083OwnerScript({
      legacyUnit,
      isolatedExitUnits: ctx.isolatedExitUnits,
    }),
  });
  if (res.code !== 0) {
    throw new Error(`tier2 port owner probe failed: ${res.stderr || res.stdout}`.trim());
  }
  return parseTier2PortOwnerProbe(res.stdout);
}

export async function fetchLegacyExitXrayJson(ctx: Tier2HandoverHostContext): Promise<string> {
  const cfg =
    ctx.resolvedConfigPath ??
    (await resolveLegacyExitXrayConfigOnHost(ctx));
  const res = await execOnExitProfile({
    ...ctx,
    remoteScript: `#!/bin/bash
set -euo pipefail
cat ${shellQuote(cfg)}
`,
  });
  if (res.code !== 0 || !res.stdout.trim()) {
    throw new Error(`failed to read legacy exit xray config (${cfg})`);
  }
  return res.stdout;
}

export async function stripLegacyTier2OnExitHost(ctx: Tier2HandoverHostContext): Promise<void> {
  const legacyUnit = ctx.legacyUnit ?? LEGACY_EXIT_XRAY_UNIT;
  const configPath = ctx.resolvedConfigPath ?? (await resolveLegacyExitXrayConfigOnHost(ctx));
  const raw = await fetchLegacyExitXrayJson({ ...ctx, resolvedConfigPath: configPath });
  const stripped = stripTier2InboundFromLegacyExitXrayJson(raw);
  const res = await execOnExitProfile({
    ...ctx,
    remoteScript: renderLegacyExitStripTier2Script({
      pairId: ctx.pairId,
      legacyUnit,
      strippedJson: stripped,
      configPath,
    }),
    timeoutMs: 180_000,
  });
  if (res.code !== 0) {
    throw new Error(`legacy exit tier2 strip failed: ${res.stderr || res.stdout}`.trim());
  }
  const owner = await probe12083OwnerOnExit(ctx);
  if (owner === "legacy") {
    throw new Error("legacy exit xray still owns tier2 internal port after tier2 inbound strip");
  }
}

export async function readLegacyExitTier2BackupOnHost(ctx: Tier2HandoverHostContext): Promise<string> {
  const backup = legacyExitXrayBackupPath(ctx.pairId);
  const res = await execOnExitProfile({
    ...ctx,
    remoteScript: `#!/bin/bash
set -euo pipefail
cat ${shellQuote(backup)}
`,
  });
  if (res.code !== 0 || !res.stdout.trim()) {
    throw new Error(`failed to read legacy tier2 handover backup (${backup})`);
  }
  return res.stdout;
}

export async function restartLegacyExitXrayOnHost(ctx: Tier2HandoverHostContext): Promise<void> {
  const legacyUnit = ctx.legacyUnit ?? LEGACY_EXIT_XRAY_UNIT;
  const res = await execOnExitProfile({
    ...ctx,
    remoteScript: renderRestartLegacyExitXrayScript(legacyUnit),
  });
  if (res.code !== 0) {
    throw new Error(`legacy exit xray restart failed: ${res.stderr || res.stdout}`.trim());
  }
}

export async function releaseIsolatedAndRestoreLegacyTier2OnExitHost(ctx: Tier2HandoverHostContext): Promise<void> {
  const legacyUnit = ctx.legacyUnit ?? LEGACY_EXIT_XRAY_UNIT;
  const configPath = ctx.resolvedConfigPath ?? (await resolveLegacyExitXrayConfigOnHost(ctx));
  const backupJson = await readLegacyExitTier2BackupOnHost(ctx);
  const legacyTierListenPorts = legacyExitNonTier2ListenPorts(backupJson);
  if (legacyTierListenPorts.length === 0) {
    throw new Error("legacy tier2 handover backup has no non-tier2 listener ports to verify after restore");
  }
  const probeScript = renderProbe12083OwnerScript({
    legacyUnit,
    isolatedExitUnits: ctx.isolatedExitUnits,
  });
  const res = await execOnExitProfile({
    ...ctx,
    remoteScript: renderHandoverReleaseAndRestoreScript({
      pairId: ctx.pairId,
      legacyUnit,
      configPath,
      isolatedExitUnits: ctx.isolatedExitUnits,
      probeScript,
      legacyTierListenPorts,
    }),
    timeoutMs: 300_000,
  });
  if (res.code !== 0) {
    throw new Error(`legacy tier2 handover restore failed: ${res.stderr || res.stdout}`.trim());
  }
}

export async function assertLegacyExitBackupOnHost(ctx: Tier2HandoverHostContext): Promise<void> {
  const res = await execOnExitProfile({
    ...ctx,
    remoteScript: renderAssertLegacyExitBackupPresentScript(ctx.pairId),
  });
  if (res.code !== 0) {
    throw new Error((res.stderr || res.stdout || "backup missing").trim());
  }
}

export async function recordTier2NginxBaselineOnExit(
  ctx: Tier2HandoverHostContext,
  serverName: string,
  tier2Path: string,
): Promise<Tier2NginxProbeBaseline> {
  const res = await execOnExitProfile({
    ...ctx,
    remoteScript: renderProbeTier2ThroughNginxScript(
      TIER2_XHTTP_TLS_PORT,
      serverName,
      tier2Path,
      "record",
    ),
    timeoutMs: 60_000,
  });
  if (res.code !== 0) {
    throw new Error(`tier2 nginx baseline probe failed: ${res.stderr || res.stdout}`.trim());
  }
  const parsed = parseTier2NginxProbeResult(res.stdout);
  const baseline = { ...parsed, path: tier2Path };
  assertTier2NginxProbeRecordAcceptable(baseline);
  return baseline;
}

export async function verifyTier2NginxBaselineOnExit(
  ctx: Tier2HandoverHostContext,
  serverName: string,
  baseline: Tier2NginxProbeBaseline,
): Promise<void> {
  const res = await execOnExitProfile({
    ...ctx,
    remoteScript: renderProbeTier2ThroughNginxScript(
      TIER2_XHTTP_TLS_PORT,
      serverName,
      baseline.path,
      "verify",
      baseline,
    ),
    timeoutMs: 60_000,
  });
  if (res.code !== 0) {
    throw new Error(`tier2 end-to-end nginx verify failed: ${res.stderr || res.stdout}`.trim());
  }
}

export async function restoreLegacyExitTier2OnExitHost(ctx: Tier2HandoverHostContext): Promise<void> {
  await releaseIsolatedAndRestoreLegacyTier2OnExitHost(ctx);
}

export async function finalizeTier2HandoverBackupOnHost(ctx: Tier2HandoverHostContext): Promise<void> {
  const res = await execOnExitProfile({
    ...ctx,
    remoteScript: renderFinalizeTier2HandoverBackupScript(ctx.pairId),
  });
  if (res.code !== 0) {
    throw new Error(`tier2 handover finalize failed: ${res.stderr || res.stdout}`.trim());
  }
}