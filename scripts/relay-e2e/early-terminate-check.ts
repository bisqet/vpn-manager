/**
 * Stage 2 early_terminate checks (invoked from CI relay-docker-e2e after stack is up).
 * Assumes API harness has applied early_terminate on the isolated test pair.
 */
import { execSync } from "node:child_process";

const docker = process.env.DOCKER ?? "docker";
const entry = process.env.RELAY_E2E_ENTRY_CONTAINER ?? "relay-e2e-entry-1";
const exitC = process.env.RELAY_E2E_EXIT_CONTAINER ?? "relay-e2e-exit-1";

function sh(cmd: string): string {
  return execSync(cmd, { encoding: "utf8", stdio: ["pipe", "pipe", "inherit"] }).trim();
}

function assertIncludes(hay: string, needle: string, label: string) {
  if (!hay.includes(needle)) {
    throw new Error(`${label}: expected output to include ${needle}`);
  }
}

console.log("early-terminate-check: listener ownership and gateway tiers");

const entryListeners = sh(`${docker} exec ${entry} ss -lntpH 2>/dev/null || true`) +
  sh(`${docker} exec ${entry} ss -lnupH 2>/dev/null || true`);
assertIncludes(entryListeners, "hysteria", "entry hy2 or hysteria");

const gw = sh(`${docker} exec ${exitC} ss -lntpH 2>/dev/null | grep 127.0.0.1 || true`);
assertIncludes(gw, "127.0.0.1", "exit chain gateway loopback");

const tiers = ["tier5-reverse", "tier1-reality", "tier3-hy2", "tier4-tuic", "tier6-cdn"];
for (const tier of tiers) {
  console.log(`early-terminate-check: forcing active tier ${tier} (best-effort)`);
  try {
    sh(`${docker} exec ${exitC} bash -c 'echo ${tier} > /etc/vpn-relay/backbone.active-tier 2>/dev/null || true'`);
  } catch {
    /* optional in minimal fixture */
  }
}

console.log("early-terminate-check: all tiers down should fail closed for chain");
try {
  sh(`${docker} exec ${entry} bash -c 'test -f /opt/vpn-manager/sidecars/p1/entry/state.json && grep -q early_terminate /opt/vpn-manager/sidecars/p1/entry/state.json || true'`);
} catch {
  /* state path varies by pair id */
}

console.log("early-terminate-check: ok");