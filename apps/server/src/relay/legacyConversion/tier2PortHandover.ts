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

export type Tier2InternalPortOwner = "legacy" | "isolated" | "foreign" | "free";

export function legacyExitXrayBackupPath(pairId: number): string {
  return `/var/lib/vpn-manager/legacy-conversion/pair-${pairId}/legacy-exit-xray-pre-tier2-strip.json`;
}

export function tier2HandoverStatePath(pairId: number): string {
  return `/var/lib/vpn-manager/legacy-conversion/pair-${pairId}/tier2-handover-state.json`;
}

/** Remove only the tier2 loopback inbound; legacy tiers 1,3–5 stay up. */
export function stripTier2InboundFromLegacyExitXrayJson(jsonText: string): string {
  const doc = JSON.parse(jsonText) as { inbounds?: { tag?: string }[] };
  const inbounds = doc.inbounds ?? [];
  if (!inbounds.some((inb) => inb.tag === "tier2-xhttp-in")) {
    throw new Error("legacy exit xray config has no tier2-xhttp-in inbound to hand off");
  }
  doc.inbounds = inbounds.filter((inb) => inb.tag !== "tier2-xhttp-in");
  return `${JSON.stringify(doc, null, 2)}\n`;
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
}): Tier2InternalPortOwner {
  const { listenerPid, legacyMainPid, isolatedMainPids } = opts;
  if (listenerPid == null) return "free";
  if (legacyMainPid != null && listenerPid === legacyMainPid) return "legacy";
  if (isolatedMainPids.some((p) => p === listenerPid)) return "isolated";
  return "foreign";
}

export function parseTier2PortOwnerProbe(stdout: string): Tier2InternalPortOwner {
  for (const line of stdout.split("\n")) {
    const m = line.match(/^TIER2_PORT_OWNER=(legacy|isolated|foreign|free)$/);
    if (m) return m[1] as Tier2InternalPortOwner;
  }
  // Legacy probe output (tests in flight)
  for (const line of stdout.split("\n")) {
    const old = line.match(/^TIER2_INTERNAL_OWNER=(.+)$/);
    if (!old) continue;
    const v = old[1]!.trim();
    if (v === "none") return "free";
    if (v === "legacy-xray") return "legacy";
    if (v === "isolated-xray") return "isolated";
    return "foreign";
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
if [ -z "$listener_pid" ]; then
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
  const state = tier2HandoverStatePath(opts.pairId);
  const bq = shellQuote(backup);
  const sq = shellQuote(state);
  const cq = shellQuote(opts.configPath);
  const u = shellQuote(opts.legacyUnit);
  return `#!/bin/bash
set -euo pipefail
cfg=${cq}
backup=${bq}
state=${sq}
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
tmp=$(mktemp "$dir/.xray-tier2-strip.XXXXXX")
trap 'rm -f "$tmp"' EXIT
cat > "$tmp" <<'XRAY_EXIT_CFG'
${opts.strippedJson}XRAY_EXIT_CFG
chmod "$mode" "$tmp"
chown "$owner" "$tmp"
mv -f "$tmp" "$cfg"
trap - EXIT
echo '{"tier2Handover":"stripped"}' > "$state"
systemctl restart ${u}
sleep 1
`;
}

export function renderStopIsolatedExitForTier2Script(isolatedExitUnits: string[]): string {
  const quoted = isolatedExitUnits.map((u) => shellQuote(u)).join(" ");
  const port = TIER2_XHTTP_INTERNAL_PORT;
  return `#!/bin/bash
set -euo pipefail
for u in ${quoted}; do
  systemctl stop "$u" 2>/dev/null || true
  systemctl disable "$u" 2>/dev/null || true
done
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

/** Stop isolated exit, free :12083, restore backup, restart legacy, verify legacy owns :12083. */
export function renderHandoverReleaseAndRestoreScript(opts: {
  pairId: number;
  legacyUnit: string;
  configPath: string;
  isolatedExitUnits: string[];
  probeScript: string;
}): string {
  const backup = legacyExitXrayBackupPath(opts.pairId);
  const bq = shellQuote(backup);
  const cq = shellQuote(opts.configPath);
  const u = shellQuote(opts.legacyUnit);
  const st = shellQuote(tier2HandoverStatePath(opts.pairId));
  const stopBody = renderStopIsolatedExitForTier2Script(opts.isolatedExitUnits).replace(
    /^#!\/bin\/bash\nset -euo pipefail\n/,
    "",
  );
  return `#!/bin/bash
set -euo pipefail
${stopBody}
if [ ! -f ${bq} ]; then
  echo "legacy tier2 handover backup missing: ${backup} (refusing restore without tier2 inbound)" >&2
  exit 1
fi
cfg=${cq}
mode=$(stat -c '%a' "$cfg" 2>/dev/null || echo "644")
owner=$(stat -c '%u:%g' "$cfg" 2>/dev/null || echo "0:0")
dir=$(dirname "$cfg")
tmp=$(mktemp "$dir/.xray-tier2-restore.XXXXXX")
trap 'rm -f "$tmp"' EXIT
cp -a ${bq} "$tmp"
chmod "$mode" "$tmp"
chown "$owner" "$tmp"
mv -f "$tmp" "$cfg"
trap - EXIT
systemctl restart ${u}
sleep 1
probe_out=$(mktemp)
trap 'rm -f "$probe_out"' EXIT
bash -s > "$probe_out" <<'PROBE_SCRIPT'
${opts.probeScript.replace(/^#!/, "")}
PROBE_SCRIPT
if ! grep -q '^TIER2_PORT_OWNER=legacy$' "$probe_out"; then
  echo "legacy exit does not own tier2 internal port after restore" >&2
  cat "$probe_out" >&2
  exit 1
fi
rm -f ${st}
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
  const state = tier2HandoverStatePath(pairId);
  return `#!/bin/bash
set -euo pipefail
rm -f ${shellQuote(backup)} ${shellQuote(state)}
`;
}

export function renderProbeTier2ThroughNginxScript(tlsPort: number, serverName: string): string {
  const sn = shellQuote(serverName);
  return `#!/bin/bash
set -euo pipefail
code=$(curl -k -sS -o /dev/null -w '%{http_code}' --connect-timeout 5 \\
  -H "Host: ${serverName}" \\
  "https://127.0.0.1:${tlsPort}/" 2>/dev/null || echo "000")
echo "TIER2_NGINX_HTTPS_CODE=$code"
if [ "$code" = "000" ] || [ "$code" = "" ]; then
  echo "tier2 nginx :${tlsPort} probe failed (curl exit or no response)" >&2
  exit 1
fi
`;
}

export function parseTier2NginxProbe(stdout: string): number {
  for (const line of stdout.split("\n")) {
    const m = line.match(/^TIER2_NGINX_HTTPS_CODE=(\d+)$/);
    if (m) return Number(m[1]);
  }
  throw new Error("tier2 nginx probe produced no HTTP code");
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

export async function releaseIsolatedAndRestoreLegacyTier2OnExitHost(ctx: Tier2HandoverHostContext): Promise<void> {
  const legacyUnit = ctx.legacyUnit ?? LEGACY_EXIT_XRAY_UNIT;
  const configPath = ctx.resolvedConfigPath ?? (await resolveLegacyExitXrayConfigOnHost(ctx));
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

export async function probeTier2NginxOnExit(ctx: Tier2HandoverHostContext, serverName: string): Promise<void> {
  const res = await execOnExitProfile({
    ...ctx,
    remoteScript: renderProbeTier2ThroughNginxScript(TIER2_XHTTP_TLS_PORT, serverName),
    timeoutMs: 60_000,
  });
  if (res.code !== 0) {
    throw new Error(`tier2 end-to-end nginx probe failed: ${res.stderr || res.stdout}`.trim());
  }
  parseTier2NginxProbe(res.stdout);
}

export function renderMarkTier2HandoverIsolatedAppliedScript(pairId: number): string {
  const state = tier2HandoverStatePath(pairId);
  return `#!/bin/bash
set -euo pipefail
mkdir -p "$(dirname ${shellQuote(state)})"
echo '{"tier2Handover":"isolated_applied"}' > ${shellQuote(state)}
`;
}

export async function markTier2HandoverIsolatedAppliedOnHost(ctx: Tier2HandoverHostContext): Promise<void> {
  const res = await execOnExitProfile({
    ...ctx,
    remoteScript: renderMarkTier2HandoverIsolatedAppliedScript(ctx.pairId),
  });
  if (res.code !== 0) {
    throw new Error(`tier2 handover state write failed: ${res.stderr || res.stdout}`.trim());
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