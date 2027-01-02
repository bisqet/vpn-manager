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

function parseHy2Userpass(yaml: string): { user: string; pass: string } {
  const lines = yaml.split("\n");
  let inBlock = false;
  let blockIndent = 0;
  for (const line of lines) {
    if (/^\s*userpass:\s*$/.test(line)) {
      inBlock = true;
      blockIndent = (line.match(/^\s*/)?.[0] ?? "").length + 2;
      continue;
    }
    if (inBlock) {
      const indent = (line.match(/^\s*/)?.[0] ?? "").length;
      if (line.trim() && indent < blockIndent) break;
      const m = line.match(/^\s+([^:]+):\s*(.+?)\s*$/);
      if (m && indent >= blockIndent) return { user: m[1]!.trim(), pass: m[2]!.trim() };
    }
  }
  throw new Error("early_terminate: could not parse entry hy2 userpass");
}

function deriveBackboneStateDir(entryEtc: string): string {
  const base = entryEtc.split("/").pop() ?? "";
  const isolated = base.match(/^bb-(.+)-entry$/);
  if (isolated) {
    return `/var/lib/vpn-backbone/${isolated[1]}-entry`;
  }
  return "/var/lib/vpn-backbone";
}

function hy2ProofClient(opts: { server: string; hy2User: string; hy2Pass: string; obfs: string }) {
  const auth = `${opts.hy2User}:${opts.hy2Pass}`.replace(/'/g, "'\\''");
  sh(
    `${docker} exec ${exitC} env HY2_REQUIRE_LOCAL_SERVER=0 HY2_SERVER='${opts.server}' HY2_AUTH='${auth}' HY2_OBFS='${opts.obfs}' bash /docker/hy2-proof-client.sh`,
  );
}

console.log("early-terminate-check: verifying early_terminate artifacts");

readFileSync(HARNESS_STATE, "utf8");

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
const hy2Creds = parseHy2Userpass(hy2Yaml);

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
const stateDir = deriveBackboneStateDir(entryEtc);
sh(
  `${docker} exec -e STATE_DIR=${stateDir} ${entry} bash -c 'mkdir -p "$STATE_DIR" && if [ ! -f "$STATE_DIR/state.json" ]; then printf "%s\\n" '"'"'{"active_tier":"tier5-reverse"}'"'"' > "$STATE_DIR/state.json"; fi'`,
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
    hy2ProofClient({ server: hy2Server, hy2User: hy2Creds.user, hy2Pass: hy2Creds.pass, obfs: hy2Obfs });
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

console.log("early-terminate-check: drop backbone tiers; entry hysteria must stay up");
const hy2StillUp = () =>
  sh(`${docker} exec ${entry} bash -c 'pgrep -af "hysteria server" 2>/dev/null | grep -F entry/hy2 || true'`);
sh(`${docker} exec ${entry} bash /docker/early-terminate-drop-backbone.sh drop 172.30.0.20`);
try {
  assertIncludes(hy2StillUp(), "entry/hy2", "entry hy2 remains running during fail-closed");
  sh(
    `${docker} exec ${exitC} env HY2_SERVER='${hy2Server}' HY2_AUTH='${`${hy2Creds.user}:${hy2Creds.pass}`.replace(/'/g, "'\\''")}' HY2_OBFS='${hy2Obfs}' HY2_MARKER_URL='http://172.30.0.20:18881/' bash /docker/hy2-proof-expect-fail.sh`,
  );
  const sink = sh(
    `${docker} exec ${exitC} bash -lc 'curl -fsS --max-time 3 http://127.0.0.1:18881/ || true'`,
  );
  if (!sink.includes("EXIT_FOREIGN_MARKER")) {
    throw new Error("early_terminate: exit sink marker missing while checking fail-closed");
  }
  sh(
    `${docker} exec ${entry} bash -lc 'grep -q early-term-probe.test /etc/hosts || echo "172.30.0.10 early-term-probe.test" >> /etc/hosts'`,
  );
  sh(
    `${docker} exec ${exitC} env HY2_REQUIRE_LOCAL_SERVER=0 HY2_SERVER='${hy2Server}' HY2_AUTH='${`${hy2Creds.user}:${hy2Creds.pass}`.replace(/'/g, "'\\''")}' HY2_OBFS='${hy2Obfs}' HY2_MARKER_URL='http://early-term-probe.test:18880/' HY2_EXPECT_MARKER='RU_ENTRY_MARKER' bash /docker/hy2-proof-client.sh`,
  );
  const entrySinkProbe = sh(
    `${docker} exec ${entry} bash -lc 'curl -fsS --max-time 2 http://127.0.0.1:19981/ 2>/dev/null || echo ENTRY_FOREIGN_SINK_EMPTY'`,
  );
  console.log(
    `early-terminate-check: fail-closed entry egress sink: ${entrySinkProbe.includes("ENTRY_FOREIGN_SINK_EMPTY") || entrySinkProbe.trim() === "" ? "empty" : entrySinkProbe}`,
  );
  const dnsSinkProbe = sh(
    `${docker} exec ${entry} bash -lc 'curl -fsS --max-time 2 http://127.0.0.1:19982/dns-probe 2>/dev/null || echo DNS_SINK_EMPTY'`,
  );
  console.log(
    `early-terminate-check: DNS sink (non-matching domain path): ${dnsSinkProbe.includes("DNS_SINK_EMPTY") ? "empty" : dnsSinkProbe}`,
  );
  console.log("early-terminate-check: fail-closed and direct-rule ok");
} finally {
  sh(`${docker} exec ${entry} bash /docker/early-terminate-drop-backbone.sh restore 172.30.0.20`);
}

console.log("early-terminate-check: recovery with failover order");
const recoveryOrder = proved.length > 0 ? proved : ["tier5-reverse"];
for (const tier of recoveryOrder) {
  sh(
    `${docker} exec ${entry} env RELAY_E2E_DOCKER=1 bash /docker/early-terminate-force-tier.sh '${tier}' '${entryEtc}' '${stateDir}'`,
  );
  hy2ProofClient({ server: hy2Server, hy2User: hy2Creds.user, hy2Pass: hy2Creds.pass, obfs: hy2Obfs });
  console.log(`early-terminate-check: recovery tier ${tier} ok`);
}

console.log("early-terminate-check: ok");