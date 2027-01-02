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
terminated_port_listening() {
  local port="$1"
  local proto="$2"
  local ss_args="-ltnH"
  [ "$proto" = "udp" ] && ss_args="-lunH"
  ss $ss_args 2>/dev/null | grep -qE ":\${port}([[:space:]]|$)"
}
terminated_port_holder() {
  local port="$1"
  local proto="$2"
  ss -lntupH 2>/dev/null | grep -E ":\${port}([[:space:]]|$)" | head -1 || true
}
wait_terminated_port_once() {
  local port="$1"
  local proto="$2"
  for _ in $(seq 1 120); do
    terminated_port_listening "$port" "$proto" || return 0
    sleep 0.25
  done
  return 1
}
wait_terminated_port() {
  local port="$1"
  local proto="$2"
  local holder=""
  if wait_terminated_port_once "$port" "$proto"; then return 0; fi
  holder="$(terminated_port_holder "$port" "$proto")"
  if [ -f /docker/e2e-mode ]; then
    # Docker exit_only still forwards these public ports with rathole-server.
    # Production drops the matching fwd-* by restarting entry backbone xray.
    if printf '%s' "$holder" | grep -q rathole; then
      pkill -x rathole 2>/dev/null || true
      for _ in $(seq 1 25); do
        pgrep -x rathole >/dev/null || break
        sleep 0.2
      done
    fi
    if wait_terminated_port_once "$port" "$proto"; then return 0; fi
    holder="$(terminated_port_holder "$port" "$proto")"
  fi
  echo "terminated public port :\${port}/\${proto} still held after entry backbone restart\${holder:+: \$holder}" >&2
  return 1
}
${waits.join("\n")}
`;
}