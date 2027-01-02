import type { RelayPairConfig } from "./types";
import { DEFAULT_RATHOLE_SERVICES } from "./defaults";
import type { EntryTerminationPlan } from "./relayEntryTermination";

/** Bash: after entry backbone reload, wait until terminated protocol public binds are gone. */
export function buildTerminatedPublicPortsWaitShell(
  plan: EntryTerminationPlan,
  config: RelayPairConfig,
): string {
  if (!plan.early || plan.terminatedServices.length === 0) {
    return "true";
  }
  const services = config.ratholeServices ?? DEFAULT_RATHOLE_SERVICES;
  const terminated = new Set(plan.terminatedServices);
  const waits: string[] = [];
  for (const svc of services) {
    if (!terminated.has(svc.name)) continue;
    const port = svc.entryBindPort;
    if (port == null || port <= 0) continue;
    const proto = svc.protocol === "udp" ? "udp" : "tcp";
    waits.push(`wait_terminated_port ${port} ${proto}`);
  }
  if (waits.length === 0) return "true";

  return `set -euo pipefail
wait_terminated_port() {
  local port="$1"
  local proto="$2"
  local ss_args="-ltnH"
  [ "$proto" = "udp" ] && ss_args="-lunH"
  local pattern=":\${port}([[:space:]]|$)"
  for _ in $(seq 1 120); do
    ss $ss_args 2>/dev/null | grep -qE "$pattern" || return 0
    sleep 0.25
  done
  echo "terminated public port :\${port}/\${proto} still held after entry backbone restart" >&2
  ss -lntupH 2>/dev/null >&2 || true
  return 1
}
${waits.join("\n")}
`;
}