import { XRAY_BACKBONE_EXIT_LEGACY_CONFIG_PATH, XRAY_BACKBONE_EXIT_SYSTEMD_UNIT, TIER2_XHTTP_INTERNAL_PORT } from "../xrayTieredBackbone/constants";
import type { SshExecFn } from "../../vpn/sshExec";
import {
  buildProfileSshTarget,
  execSshWithMgmtTunnelFallback,
  resolveProfileSshEndpoint,
} from "../../vpn/mgmtTunnelTransport";
import { decryptSshCredential } from "../../vpn/sshCredential";
import type { Database } from "bun:sqlite";

export const LEGACY_EXIT_XRAY_CONFIG_PATH = XRAY_BACKBONE_EXIT_LEGACY_CONFIG_PATH;
export const LEGACY_EXIT_XRAY_UNIT = XRAY_BACKBONE_EXIT_SYSTEMD_UNIT;

export function legacyExitXrayBackupPath(pairId: number): string {
  return `/var/lib/vpn-manager/legacy-conversion/pair-${pairId}/legacy-exit-xray-pre-tier2-strip.json`;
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

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export function renderProbe12083OwnerScript(): string {
  return `#!/bin/bash
set -euo pipefail
PORT=${TIER2_XHTTP_INTERNAL_PORT}
line=$(ss -H -ltnp "( sport = :$PORT )" 2>/dev/null | head -n 1 || true)
echo "TIER2_INTERNAL_LINE=$line"
if [ -z "$line" ]; then
  echo "TIER2_INTERNAL_OWNER=none"
  exit 0
fi
if echo "$line" | grep -q 'users:((\"xray\"'; then
  if echo "$line" | grep -qi 'vpn-backbone-xray-exit'; then
    echo "TIER2_INTERNAL_OWNER=legacy-xray"
  else
    echo "TIER2_INTERNAL_OWNER=isolated-xray"
  fi
else
  echo "TIER2_INTERNAL_OWNER=other"
fi
`;
}

export function parse12083Owner(stdout: string): "legacy-xray" | "isolated-xray" | "none" | "other" {
  for (const line of stdout.split("\n")) {
    const m = line.match(/^TIER2_INTERNAL_OWNER=(.+)$/);
    if (m) return m[1]!.trim() as ReturnType<typeof parse12083Owner>;
  }
  return "other";
}

export function renderLegacyExitStripTier2Script(pairId: number, strippedJson: string): string {
  const cfg = LEGACY_EXIT_XRAY_CONFIG_PATH;
  const backup = legacyExitXrayBackupPath(pairId);
  const bq = shellQuote(backup);
  const cq = shellQuote(cfg);
  return `#!/bin/bash
set -euo pipefail
mkdir -p $(dirname ${bq})
if [ ! -f ${cq} ]; then
  echo "legacy exit xray config missing: ${cfg}" >&2
  exit 1
fi
if [ ! -f ${bq} ]; then
  cp -a ${cq} ${bq}
fi
cat > ${cq} <<'XRAY_EXIT_CFG'
${strippedJson}XRAY_EXIT_CFG
systemctl restart ${LEGACY_EXIT_XRAY_UNIT}
sleep 1
`;
}

export function renderLegacyExitRestoreTier2Script(pairId: number): string {
  const cfg = LEGACY_EXIT_XRAY_CONFIG_PATH;
  const backup = legacyExitXrayBackupPath(pairId);
  return `#!/bin/bash
set -euo pipefail
if [ -f ${shellQuote(backup)} ]; then
  cp -a ${shellQuote(backup)} ${shellQuote(cfg)}
  systemctl restart ${LEGACY_EXIT_XRAY_UNIT}
  sleep 1
fi
`;
}

export function renderRemoveLegacyExitTier2BackupScript(pairId: number): string {
  const backup = legacyExitXrayBackupPath(pairId);
  return `#!/bin/bash
set -euo pipefail
rm -f ${shellQuote(backup)}
`;
}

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

export async function fetchLegacyExitXrayJson(opts: {
  db: Database;
  masterKey: Uint8Array;
  exitProfileId: number;
  sshExec: SshExecFn;
}): Promise<string> {
  const res = await execOnExitProfile({
    ...opts,
    remoteScript: `#!/bin/bash
set -euo pipefail
cat ${shellQuote(LEGACY_EXIT_XRAY_CONFIG_PATH)}
`,
  });
  if (res.code !== 0 || !res.stdout.trim()) {
    throw new Error(`failed to read legacy exit xray config (${LEGACY_EXIT_XRAY_CONFIG_PATH})`);
  }
  return res.stdout;
}

export async function probe12083OwnerOnExit(opts: {
  db: Database;
  masterKey: Uint8Array;
  exitProfileId: number;
  sshExec: SshExecFn;
}): Promise<ReturnType<typeof parse12083Owner>> {
  const res = await execOnExitProfile({ ...opts, remoteScript: renderProbe12083OwnerScript() });
  return parse12083Owner(res.stdout);
}

export async function stripLegacyTier2OnExitHost(opts: {
  db: Database;
  masterKey: Uint8Array;
  exitProfileId: number;
  pairId: number;
  sshExec: SshExecFn;
}): Promise<void> {
  const raw = await fetchLegacyExitXrayJson(opts);
  const stripped = stripTier2InboundFromLegacyExitXrayJson(raw);
  const res = await execOnExitProfile({
    ...opts,
    remoteScript: renderLegacyExitStripTier2Script(opts.pairId, stripped),
    timeoutMs: 180_000,
  });
  if (res.code !== 0) {
    throw new Error(`legacy exit tier2 strip failed: ${res.stderr || res.stdout}`.trim());
  }
  const owner = await probe12083OwnerOnExit(opts);
  if (owner === "legacy-xray") {
    throw new Error("legacy exit xray still owns tier2 internal port after tier2 inbound strip");
  }
}

export async function restoreLegacyExitTier2OnExitHost(opts: {
  db: Database;
  masterKey: Uint8Array;
  exitProfileId: number;
  pairId: number;
  sshExec: SshExecFn;
}): Promise<void> {
  await execOnExitProfile({
    ...opts,
    remoteScript: renderLegacyExitRestoreTier2Script(opts.pairId),
    timeoutMs: 180_000,
  });
}