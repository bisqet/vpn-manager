/**
 * Stage 2 early_terminate checks (invoked from CI relay-docker-e2e after stack is up).
 */
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const docker = process.env.DOCKER ?? "docker";
const entry = process.env.RELAY_E2E_ENTRY_CONTAINER ?? "relay-e2e-entry-1";
const exitC = process.env.RELAY_E2E_EXIT_CONTAINER ?? "relay-e2e-exit-1";
const ROOT = join(import.meta.dir, "../..");
const HARNESS_STATE = join(ROOT, "scripts/relay-e2e/fixtures/e2e-harness-state.json");

function sh(cmd: string): string {
  return execSync(cmd, { encoding: "utf8", stdio: ["pipe", "pipe", "inherit"] }).trim();
}

function assertIncludes(hay: string, needle: string, label: string) {
  if (!hay.includes(needle)) {
    throw new Error(`${label}: expected output to include ${needle}`);
  }
}

function hy2ProofClient(opts: { server: string; token: string; obfs: string }) {
  sh(
    `${docker} exec ${exitC} env HY2_REQUIRE_LOCAL_SERVER=0 HY2_SERVER='${opts.server}' HY2_TOKEN='${opts.token}' HY2_OBFS='${opts.obfs}' bash /docker/hy2-proof-client.sh`,
  );
}

console.log("early-terminate-check: verifying early_terminate artifacts");

const harness = JSON.parse(readFileSync(HARNESS_STATE, "utf8")) as { token: string };
const token = harness.token;

const statePath = sh(
  `${docker} exec ${entry} bash -c 'find /opt/vpn-manager/sidecars -path "*/entry/state.json" 2>/dev/null | head -1'`,
);
if (!statePath) {
  throw new Error("early_terminate: no entry/state.json found (harness may not have applied early mode)");
}
assertIncludes(sh(`${docker} exec ${entry} cat ${statePath}`), "early_terminate", "entry state mode");

const hy2ConfigPath = sh(
  `${docker} exec ${entry} bash -c 'find /opt/vpn-manager/sidecars -path "*/entry/hy2/config.yaml" 2>/dev/null | head -1'`,
);
if (!hy2ConfigPath) {
  throw new Error("early_terminate: missing entry hy2 config.yaml");
}
const hy2Yaml = sh(`${docker} exec ${entry} cat ${hy2ConfigPath}`);
const listenMatch = hy2Yaml.match(/^listen:\s*:(\d+)/m);
if (!listenMatch) {
  throw new Error("early_terminate: could not parse entry hy2 listen port");
}
const hy2Port = listenMatch[1]!;
const obfsMatch = hy2Yaml.match(/obfs:[\s\S]*?password:\s*(\S+)/m);
if (!obfsMatch) {
  throw new Error("early_terminate: could not parse entry hy2 obfs password");
}
const hy2Obfs = obfsMatch[1]!;

const hy2Listeners = sh(`${docker} exec ${entry} ss -lunpH 2>/dev/null || true`);
assertIncludes(hy2Listeners, `:${hy2Port}`, `entry hy2 UDP listen :${hy2Port}`);

if (process.env.RELAY_E2E_LOCAL_XRAY === "1") {
  const hy2Proc = sh(
    `${docker} exec ${entry} bash -c 'pgrep -af "hysteria server" 2>/dev/null | grep -F entry/hy2 || true'`,
  );
  assertIncludes(hy2Proc, "entry/hy2", "entry hy2 hysteria process");
} else {
  const entryUnits = sh(
    `${docker} exec ${entry} bash -c 'systemctl list-units --type=service --all "entry-hy2*" --no-pager --no-legend 2>/dev/null || true'`,
  );
  assertIncludes(entryUnits, "entry-hy2", "entry hy2 systemd unit");
}

const entryEtc = sh(
  `${docker} exec ${entry} bash -c 'dirname "$(find /etc/vpn-relay -name backbone-ladder.json 2>/dev/null | head -1)"'`,
);
if (!entryEtc || entryEtc === ".") {
  throw new Error("early_terminate: backbone ladder not found on entry");
}
const stateDir = sh(
  `${docker} exec ${entry} bash -lc ${JSON.stringify(
    `base=$(basename '${entryEtc}'); if [[ "$base" =~ ^bb-(.+)-entry$ ]]; then echo "/var/lib/vpn-backbone/\${BASH_REMATCH[1]}-entry"; elif [ -d /var/lib/vpn-backbone ]; then find /var/lib/vpn-backbone -mindepth 1 -maxdepth 1 -type d 2>/dev/null | head -1; else echo /var/lib/vpn-backbone; fi`,
  )}`,
);
if (!stateDir || stateDir === ".") {
  throw new Error("early_terminate: backbone state dir not found on entry");
}
sh(
  `${docker} exec ${entry} bash -lc ${JSON.stringify(
    `mkdir -p '${stateDir}' && if [ ! -f '${stateDir}/state.json' ]; then printf '%s\\n' '{"active_tier":"tier5-reverse"}' > '${stateDir}/state.json'; fi`,
  )}`,
);

const ladderRaw = sh(`${docker} exec ${entry} cat ${entryEtc}/backbone-ladder.json`);
const ladder = JSON.parse(ladderRaw) as { tiers?: string[]; forwardInboundTags?: string[] };
assertIncludes(
  ladder.forwardInboundTags?.join(",") ?? "",
  "chain-dial-in",
  "backbone ladder forwardInboundTags",
);

const gwLine = sh(`${docker} exec ${exitC} ss -lntpH 2>/dev/null | grep 127.0.0.1 || true`);
assertIncludes(gwLine, "127.0.0.1", "exit chain gateway loopback");

const tierWanted = [
  "tier5-reverse",
  "tier1-reality",
  "tier2-xhttp-tls",
  "tier3-hy2",
  "tier4-tuic",
  "tier6-cdn",
] as const;
const ladderTiers = new Set(ladder.tiers ?? []);
const hy2Server = `172.30.0.10:${hy2Port}`;
const tierResults: { tier: string; ok: boolean; note?: string }[] = [];

for (const tier of tierWanted) {
  if (!ladderTiers.has(tier)) {
    tierResults.push({ tier, ok: false, note: "not in ladder (skipped)" });
    console.log(`early-terminate-check: skip tier ${tier} (not in ladder)`);
    continue;
  }
  console.log(`early-terminate-check: forcing active tier ${tier} and proving use_chain hy2`);
  try {
    sh(
      `${docker} exec ${entry} env RELAY_E2E_DOCKER=1 bash /docker/early-terminate-force-tier.sh '${tier}' '${entryEtc}' '${stateDir}'`,
    );
    hy2ProofClient({ server: hy2Server, token, obfs: hy2Obfs });
    tierResults.push({ tier, ok: true });
    console.log(`early-terminate-check: tier ${tier} chain proof ok`);
  } catch (e) {
    const note = e instanceof Error ? e.message : String(e);
    tierResults.push({ tier, ok: false, note });
    console.error(`early-terminate-check: tier ${tier} failed: ${note}`);
    throw e;
  }
}

const proved = tierResults.filter((r) => r.ok).map((r) => r.tier);
if (proved.length === 0) {
  throw new Error("early_terminate: no tier chain proofs succeeded");
}
console.log(`early-terminate-check: use_chain proved for tiers: ${proved.join(", ")}`);

console.log("early-terminate-check: all tiers down must fail closed");
if (process.env.RELAY_E2E_LOCAL_XRAY === "1") {
  const hadBackbone = sh(
    `${docker} exec ${entry} bash -c 'pgrep -af "xray run -c /etc/vpn-relay/bb-" 2>/dev/null | head -1 || true'`,
  );
  if (!hadBackbone.trim()) {
    throw new Error("early_terminate: no entry tiered backbone xray for fail-closed test");
  }
  sh(`${docker} exec ${entry} bash -c 'pkill -f "xray run -c /etc/vpn-relay/bb-" || true'`);
  try {
    sh(
      `${docker} exec ${exitC} env HY2_SERVER='${hy2Server}' HY2_TOKEN='${token}' HY2_OBFS='${hy2Obfs}' bash /docker/hy2-proof-expect-fail.sh`,
    );
    console.log("early-terminate-check: all-tiers-down fail-closed ok");
  } finally {
    sh(`${docker} exec ${entry} bash /docker/e2e-relay-activate.sh entry`);
  }
} else {
  const backboneUnit = sh(
    `${docker} exec ${entry} bash -c 'systemctl list-units --type=service --all "vpn-backbone*" --no-pager --no-legend 2>/dev/null | awk "{print \\$1}" | grep -E "vpn-backbone-.*\\.service" | head -1'`,
  );
  if (backboneUnit) {
    sh(`${docker} exec ${entry} systemctl stop '${backboneUnit}'`);
    try {
      sh(
        `${docker} exec ${exitC} env HY2_SERVER='${hy2Server}' HY2_TOKEN='${token}' HY2_OBFS='${hy2Obfs}' bash /docker/hy2-proof-expect-fail.sh`,
      );
      console.log("early-terminate-check: all-tiers-down fail-closed ok");
    } finally {
      sh(`${docker} exec ${entry} systemctl start '${backboneUnit}' || true`);
    }
  } else {
    console.log("early-terminate-check: backbone unit not found; fail-closed covered by unit tests");
  }
}

console.log("early-terminate-check: ok");