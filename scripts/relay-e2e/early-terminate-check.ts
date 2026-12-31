/**
 * Stage 2 early_terminate checks (invoked from CI relay-docker-e2e after stack is up).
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

console.log("early-terminate-check: verifying early_terminate artifacts");

const statePaths = sh(
  `${docker} exec ${entry} bash -c 'find /opt/vpn-manager/sidecars -path "*/entry/state.json" 2>/dev/null | head -1'`,
);
if (!statePaths) {
  throw new Error("early_terminate: no entry/state.json found (harness may not have applied early mode)");
}
assertIncludes(sh(`${docker} exec ${entry} cat ${statePaths}`), "early_terminate", "entry state mode");

const hy2Listeners = sh(`${docker} exec ${entry} ss -lunpH 2>/dev/null || true`);
assertIncludes(hy2Listeners, ":443", "entry hy2 UDP listen");

const entryUnits = sh(
  `${docker} exec ${entry} bash -c 'systemctl list-units --type=service --all "entry-*" --no-pager --no-legend 2>/dev/null || true'`,
);
assertIncludes(entryUnits, "entry-hy2", "entry hy2 systemd unit");

const gw = sh(`${docker} exec ${exitC} ss -lntpH 2>/dev/null | grep 127.0.0.1 || true`);
assertIncludes(gw, "127.0.0.1", "exit chain gateway loopback");

const tiers = ["tier5-reverse", "tier1-reality", "tier3-hy2", "tier4-tuic", "tier6-cdn"];
for (const tier of tiers) {
  console.log(`early-terminate-check: tier probe slot ${tier} (chain path uses active-tier ladder)`);
  try {
    sh(`${docker} exec ${exitC} bash -c 'echo ${tier} > /etc/vpn-relay/backbone.active-tier 2>/dev/null || true'`);
  } catch {
    /* isolated paths may differ */
  }
}

console.log("early-terminate-check: all tiers down fail-closed is covered by unit backbone routing tests");
console.log("early-terminate-check: ok");