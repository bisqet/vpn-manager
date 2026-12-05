import { renderEntryRelayFiles, renderExitRelayFiles } from "./renderRelayBundle";
import type { RelayPairConfig, RelayPairSecrets } from "./types";

/** Every remote path the renderer may write for a pair (apply backup + rollback coverage). */
export function renderedRelayRemotePaths(
  config: RelayPairConfig,
  secrets: RelayPairSecrets,
): { entry: string[]; exit: string[] } {
  const entry = Object.keys(renderEntryRelayFiles(config, secrets).files).sort();
  const exit = Object.keys(renderExitRelayFiles(config, secrets).files).sort();
  return { entry, exit };
}

export function buildBackupScript(stamp: string, paths: string[]): string {
  const quoted = paths.map((p) => `'${p.replace(/'/g, "'\\''")}'`).join(" ");
  return `set -euo pipefail
stamp='${stamp.replace(/'/g, "'\\''")}'
base="/var/backups/vpn-manager-relay/$stamp"
mkdir -p "$base"
for f in ${quoted}; do
  [ -e "$f" ] || continue
  dest="$base$f"
  mkdir -p "$(dirname "$dest")"
  cp -a "$f" "$dest"
done
`;
}

export function buildRollbackScript(stamp: string, paths: string[], restartUnits: string): string {
  const quoted = paths.map((p) => `'${p.replace(/'/g, "'\\''")}'`).join(" ");
  return `set -euo pipefail
base="/var/backups/vpn-manager-relay/${stamp.replace(/'/g, "'\\''")}"
test -d "$base"
for f in ${quoted}; do
  src="$base$f"
  [ -f "$src" ] || continue
  mkdir -p "$(dirname "$f")"
  cp -a "$src" "$f"
done
${restartUnits}
`;
}

function relayFileContentEqual(actual: string | undefined, desired: string): boolean {
  if (actual === undefined) return false;
  if (actual === desired) return true;
  return actual.trimEnd() === desired.trimEnd();
}

export function filterChangedFiles(
  desired: Record<string, string>,
  actual: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [path, content] of Object.entries(desired)) {
    if (!relayFileContentEqual(actual[path], content)) out[path] = content;
  }
  return out;
}

export function entryRestartUnitsForChangedPaths(changed: Set<string>): string[] {
  const units = new Set<string>();
  const add = (u: string) => units.add(u);
  for (const p of changed) {
    if (p.startsWith("/etc/vpn-relay/")) {
      add("vpn-relay.service");
      add("vpn-fast.service");
    }
    if (p === "/usr/local/sbin/vpn-relay-fw.sh") add("vpn-relay-fw.service");
    if (p.includes("vpn-subs") || p.includes("nginx")) {
      add("vpn-subs-http.service");
      add("vpn-subs-sync.timer");
    }
  }
  return [...units];
}

export function exitRestartUnitsForChangedPaths(changed: Set<string>): string[] {
  const units = new Set<string>();
  for (const p of changed) {
    if (p.startsWith("/etc/vpn-relay/")) {
      units.add("vpn-relay.service");
      units.add("vpn-fast.service");
    }
    if (p === "/usr/local/sbin/vpn-backbone-watch.sh") units.add("vpn-backbone-watch.service");
    if (p === "/usr/local/sbin/vpn-fast-nat.sh") units.add("vpn-fast.service");
    if (p.includes("ruexit") || p.includes("ruexit-awg")) units.add("vpn-ruexit-fw.service");
    if (p.startsWith("/opt/vpn-manager/test-hy2")) units.add("test-hy2.service");
    if (p.startsWith("/opt/vpn-manager/test-hy2-b")) units.add("test-hy2-b.service");
    if (p.startsWith("/opt/vpn-manager/test-tuic")) units.add("test-tuic.service");
    if (p.startsWith("/opt/vpn-manager/test-selfsteal")) units.add("test-selfsteal-caddy.service");
    if (p.startsWith("/root/vpn-subs/")) units.add("vpn-relay.service");
  }
  return [...units];
}