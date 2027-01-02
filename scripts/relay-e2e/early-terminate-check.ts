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

function deriveBackboneStateDir(entryEtc: string): string {
  const base = entryEtc.split("/").pop() ?? "";
  const isolated = base.match(/^bb-(.+)-entry$/);
  if (isolated) {
    return `/var/lib/vpn-backbone/${isolated[1]}-entry`;
  }
  return "/var/lib/vpn-backbone";
}

function hy2ProofClient(opts: {
  server: string;
  hy2User: string;
  hy2Pass: string;
  obfs: string;
  markerUrl?: string;
  expectMarker?: string;
}) {
  const auth = `${opts.hy2User}:${opts.hy2Pass}`.replace(/'/g, "'\\''");
  const markerUrl = opts.markerUrl ?? "http://172.30.0.20:18881/";
  const expectMarker = opts.expectMarker ?? "EXIT_FOREIGN_MARKER";
  sh(
    `${docker} exec ${exitC} env HY2_REQUIRE_LOCAL_SERVER=0 HY2_SERVER='${opts.server}' HY2_AUTH='${auth}' HY2_OBFS='${opts.obfs}' HY2_MARKER_URL='${markerUrl}' HY2_EXPECT_MARKER='${expectMarker}' bash /docker/hy2-proof-client.sh`,
  );
}

function hy2ProofClientWithRetry(
  opts: Parameters<typeof hy2ProofClient>[0],
  maxAttempts = 45,
): void {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      hy2ProofClient(opts);
      return;
    } catch (e) {
      if (attempt === maxAttempts) throw e;
      if (attempt === 10 || attempt === 25) {
        sh(`${docker} exec ${entry} bash -lc '/docker/e2e-relay-activate.sh entry'`);
        sh(`${docker} exec ${exitC} bash -lc '/docker/e2e-relay-activate.sh exit'`);
        execSync("sleep 5");
      } else {
        execSync("sleep 2");
      }
    }
  }
}

function resolveEntryBackbonePaths(): { entryEtc: string; stateDir: string } {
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
  return { entryEtc, stateDir };
}

function prepareUseChainHy2(entryEtc: string, stateDir: string): void {
  sh(
    `${docker} exec ${entry} env RELAY_E2E_DOCKER=1 bash /docker/early-terminate-force-tier.sh 'tier5-reverse' '${entryEtc.replace(/'/g, "'\\''")}' '${stateDir.replace(/'/g, "'\\''")}'`,
  );
}

function sinkJson(onEntry: boolean, path: string): { count: number; queries?: string[]; paths?: string[] } {
  const c = onEntry ? entry : exitC;
  const raw = sh(
    `${docker} exec ${c} bash -lc 'curl -fsS --max-time 3 ${path} 2>/dev/null || echo "{\\"count\\":-1}"'`,
  );
  return JSON.parse(raw) as { count: number; queries?: string[]; paths?: string[] };
}

function resetSinks() {
  sh(`${docker} exec ${entry} bash -lc 'curl -fsS --max-time 2 http://127.0.0.1:19981/reset >/dev/null 2>&1 || true'`);
  sh(`${docker} exec ${entry} bash -lc 'curl -fsS --max-time 2 http://127.0.0.1:19982/dns-probe/reset >/dev/null 2>&1 || true'`);
}

function failClosedSinksForSocks(socksPort: string, label: string) {
  resetSinks();
  sh(
    `${docker} exec ${exitC} bash -lc 'curl -fsS --max-time 8 -x socks5h://127.0.0.1:${socksPort} http://early-term-leak.test:19981/ 2>/dev/null || true'`,
  );
  const egressSink = sinkJson(true, "http://127.0.0.1:19981/");
  if (egressSink.count !== 0) {
    throw new Error(
      `early_terminate: fail-closed ${label} egress sink saw ${egressSink.count} hit(s): ${(egressSink.paths ?? []).join(", ")}`,
    );
  }
  console.log(`early-terminate-check: fail-closed ${label} egress sink: empty (0 hits)`);
  sh(
    `${docker} exec ${exitC} bash -lc 'curl -fsS --max-time 8 -x socks5h://127.0.0.1:${socksPort} http://nomatch-dns-leak.test/ 2>/dev/null || true'`,
  );
  const dnsSink = sinkJson(true, "http://127.0.0.1:19982/dns-probe");
  if (dnsSink.count !== 0) {
    throw new Error(
      `early_terminate: fail-closed ${label} DNS sink saw ${dnsSink.count} queries: ${(dnsSink.queries ?? []).join(", ")}`,
    );
  }
  console.log(`early-terminate-check: fail-closed ${label} DNS sink: empty (0 queries)`);
}

function findEntrySidecar(relPath: string): string {
  return sh(
    `${docker} exec ${entry} bash -c 'find /opt/vpn-manager/sidecars -path "*/entry/${relPath}" 2>/dev/null | head -1'`,
  );
}

function parseTuicListenPort(configPathOnEntry: string): string {
  const raw = sh(`${docker} exec ${entry} cat ${configPathOnEntry}`);
  const cfg = JSON.parse(raw) as { inbounds?: { type?: string; listen_port?: number }[] };
  const tuic = cfg.inbounds?.find((i) => i.type === "tuic");
  if (!tuic?.listen_port) throw new Error("early_terminate: could not parse entry tuic listen_port");
  return String(tuic.listen_port);
}

function parseXhttpTcpPort(xrayRaw: string): string {
  const xrayJson = JSON.parse(xrayRaw) as { inbounds?: { tag?: string; port?: number }[] };
  const xhttpIn =
    xrayJson.inbounds?.find((inbound) => inbound.tag === "xhttp-reality-in") ??
    xrayJson.inbounds?.find(
      (inbound) => /xhttp/i.test(inbound.tag ?? "") && !/h3/i.test(inbound.tag ?? ""),
    );
  if (!xhttpIn?.port) throw new Error("early_terminate: entry xray config missing xhttp-reality-in port");
  return String(xhttpIn.port);
}

function parseVisionTcpPort(configPathOnEntry: string): string {
  const raw = sh(`${docker} exec ${entry} cat ${configPathOnEntry}`);
  const cfg = JSON.parse(raw) as { inbounds?: { type?: string; listen_port?: number }[] };
  const vis = cfg.inbounds?.find(
    (i) => i.type === "vless" && (i as { tls?: { reality?: unknown } }).tls?.reality,
  );
  if (!vis?.listen_port) throw new Error("early_terminate: could not parse entry vision listen_port");
  return String(vis.listen_port);
}

console.log("early-terminate-check: verifying early_terminate artifacts");

const harness = JSON.parse(readFileSync(HARNESS_STATE, "utf8")) as { token: string };
const harnessToken = harness.token;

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
if (!hy2Yaml.includes(harnessToken)) {
  throw new Error("early_terminate: entry hy2 config is missing the harness subscriber");
}

const hy2Listeners = sh(`${docker} exec ${entry} ss -lunpH 2>/dev/null || true`);
assertIncludes(hy2Listeners, `:${hy2Port}`, `entry hy2 UDP listen :${hy2Port}`);

const { entryEtc, stateDir } = resolveEntryBackbonePaths();
prepareUseChainHy2(entryEtc, stateDir);

const hy2ClientOpts = {
  server: `172.30.0.10:${hy2Port}`,
  hy2User: harnessToken,
  hy2Pass: harnessToken,
  obfs: hy2Obfs,
};

console.log("early-terminate-check: entry hy2 per-protocol handshake");
hy2ProofClientWithRetry(hy2ClientOpts);
console.log("early-terminate-check: entry hy2 protocol proof ok");

const tuicCfg = findEntrySidecar("tuic/config.json");
if (tuicCfg) {
  const tuicPort = parseTuicListenPort(tuicCfg);
  // The proof client runs on the exit, but the entry TUIC config lives on the entry.
  const tuicCfgOnExit = "/tmp/entry-tuic-config.json";
  sh(
    `${docker} exec ${entry} cat ${tuicCfg} | ${docker} exec -i ${exitC} tee ${tuicCfgOnExit} >/dev/null`,
  );
  sh(
    `${docker} exec ${exitC} env TUIC_TOKEN='${harnessToken}' TUIC_ENTRY=172.30.0.10 TUIC_PORT='${tuicPort}' TUIC_SERVER_CONFIG='${tuicCfgOnExit}' bash /docker/tuic-proof-client.sh`,
  );
  console.log(`early-terminate-check: entry tuic protocol proof ok (port ${tuicPort})`);
}

if (process.env.RELAY_E2E_DOCKER_VISION === "1") {
  const visionRequired = findEntrySidecar("vless-vision/config.json");
  const xrayRequired = findEntrySidecar("xray/config.json");
  if (!visionRequired) {
    throw new Error("RELAY_E2E_DOCKER_VISION=1 but entry vless-vision sidecar was not rendered");
  }
  if (!xrayRequired) {
    throw new Error("RELAY_E2E_DOCKER_VISION=1 but entry xray/xhttp sidecar was not rendered");
  }
}

const visionCfg = findEntrySidecar("vless-vision/config.json");
if (visionCfg) {
  const visionPort = parseVisionTcpPort(visionCfg);
  sh(
    `${docker} exec ${exitC} env XRAY_PROOF_TOKEN='${harnessToken}' XRAY_ENTRY_TCP='172.30.0.10:${visionPort}' XRAY_ENTRY_HTTPS='https://172.30.0.10:8443' XRAY_PORT_WAIT_LOOPS=30 bash /docker/xray-vision-proof.sh`,
  );
  console.log(`early-terminate-check: entry vision/REALITY protocol proof ok (tcp ${visionPort})`);
}

const xrayCfg = findEntrySidecar("xray/config.json");
if (xrayCfg) {
  const xrayRaw = sh(`${docker} exec ${entry} cat ${xrayCfg}`);
  const xhttpPort = parseXhttpTcpPort(xrayRaw);
  sh(
    `${docker} exec ${exitC} env XRAY_PROOF_TOKEN='${harnessToken}' XRAY_XHTTP_ENTRY_TCP='172.30.0.10:${xhttpPort}' XRAY_ENTRY_HTTPS='https://172.30.0.10:8443' bash /docker/xray-xhttp-proof.sh`,
  );
  console.log(`early-terminate-check: entry xHTTP/XREALITY protocol proof ok (tcp ${xhttpPort})`);
}

if (process.env.RELAY_E2E_LOCAL_XRAY === "1") {
  const hy2Proc = sh(
    `${docker} exec ${entry} bash -c 'pgrep -a hysteria 2>/dev/null | grep -E "/opt/vpn-manager/sidecars/.*/entry/hy2(-b)?/config.yaml" || true'`,
  );
  assertIncludes(hy2Proc, "entry/hy2", "entry hy2 hysteria process");
} else {
  const entryUnits = sh(
    `${docker} exec ${entry} bash -c 'systemctl list-units --type=service --all "entry-hy2*" --no-pager --no-legend 2>/dev/null || true'`,
  );
  assertIncludes(entryUnits, "entry-hy2", "entry hy2 systemd unit");
}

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
    hy2ProofClientWithRetry({ server: hy2Server, hy2User: harnessToken, hy2Pass: harnessToken, obfs: hy2Obfs });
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

function publicBackbonePorts(container: string): string {
  return sh(
    `${docker} exec ${container} python3 -c 'import glob,json
ports=set()
for path in glob.glob("/etc/vpn-relay/bb-*-*/backbone.json"):
    cfg=json.load(open(path))
    for inbound in cfg.get("inbounds") or []:
        listen=str(inbound.get("listen") or "")
        port=inbound.get("port")
        if port and listen in ("0.0.0.0", "::", ""):
            ports.add(str(port))
print(",".join(sorted(ports, key=int)))'`,
  );
}

console.log("early-terminate-check: drop backbone tiers; entry hysteria must stay up");
const hy2StillUp = () =>
  sh(`${docker} exec ${entry} bash -c 'pgrep -a hysteria 2>/dev/null | grep -E "/opt/vpn-manager/sidecars/.*/entry/hy2(-b)?/config.yaml" || true'`);
const exitBackbonePorts = publicBackbonePorts(exitC);
const entryBackbonePorts = publicBackbonePorts(entry);
if (!exitBackbonePorts && !entryBackbonePorts) {
  throw new Error("early_terminate: no public backbone ports found to drop");
}
sh(
  `${docker} exec ${entry} bash /docker/early-terminate-drop-backbone.sh drop 172.30.0.20 '${exitBackbonePorts}' '${entryBackbonePorts}'`,
);
try {
  assertIncludes(hy2StillUp(), "entry/hy2", "entry hy2 remains running during fail-closed");
  sh(
    `${docker} exec ${exitC} env HY2_SERVER='${hy2Server}' HY2_AUTH='${`${harnessToken}:${harnessToken}`.replace(/'/g, "'\\''")}' HY2_OBFS='${hy2Obfs}' HY2_MARKER_URL='http://172.30.0.20:18881/' bash /docker/hy2-proof-expect-fail.sh`,
  );
  const sink = sh(
    `${docker} exec ${exitC} bash -lc 'curl -fsS --max-time 3 http://127.0.0.1:18881/ || true'`,
  );
  if (!sink.includes("EXIT_FOREIGN_MARKER")) {
    throw new Error("early_terminate: exit sink marker missing while checking fail-closed");
  }
  resetSinks();
  sh(
    `${docker} exec ${entry} bash -lc 'grep -q early-term-probe.test /etc/hosts || echo "172.30.0.10 early-term-probe.test" >> /etc/hosts'`,
  );
  sh(
    `${docker} exec ${entry} bash -lc 'grep -q early-term-leak.test /etc/hosts || echo "172.30.0.10 early-term-leak.test" >> /etc/hosts'`,
  );
  sh(
    `${docker} exec ${exitC} env HY2_REQUIRE_LOCAL_SERVER=0 HY2_SERVER='${hy2Server}' HY2_AUTH='${`${harnessToken}:${harnessToken}`.replace(/'/g, "'\\''")}' HY2_OBFS='${hy2Obfs}' HY2_MARKER_URL='http://early-term-probe.test:18880/' HY2_EXPECT_MARKER='RU_ENTRY_MARKER' bash /docker/hy2-proof-client.sh`,
  );
  console.log("early-terminate-check: direct-rule probe (early-term-probe.test) ok");
  sh(
    `${docker} exec ${exitC} bash -lc 'curl -fsS --max-time 8 -x socks5h://127.0.0.1:11082 http://early-term-leak.test:19981/ 2>/dev/null || true'`,
  );
  const egressSink = sinkJson(true, "http://127.0.0.1:19981/");
  if (egressSink.count !== 0) {
    throw new Error(
      `early_terminate: fail-closed entry egress sink saw ${egressSink.count} hit(s): ${(egressSink.paths ?? []).join(", ")}`,
    );
  }
  console.log("early-terminate-check: fail-closed entry egress sink: empty (0 hits)");
  sh(
    `${docker} exec ${exitC} bash -lc 'curl -fsS --max-time 8 -x socks5h://127.0.0.1:11082 http://nomatch-dns-leak.test/ 2>/dev/null || true'`,
  );
  const dnsSink = sinkJson(true, "http://127.0.0.1:19982/dns-probe");
  if (dnsSink.count !== 0) {
    throw new Error(
      `early_terminate: entry DNS sink saw ${dnsSink.count} queries: ${(dnsSink.queries ?? []).join(", ")}`,
    );
  }
  console.log("early-terminate-check: DNS sink (non-matching domain path): empty (0 queries)");
  if (tuicCfg) {
    const tuicPort = parseTuicListenPort(tuicCfg);
    const tuicCfgOnExit = "/tmp/entry-tuic-config-failclosed.json";
    sh(
      `${docker} exec ${entry} cat ${tuicCfg} | ${docker} exec -i ${exitC} tee ${tuicCfgOnExit} >/dev/null`,
    );
    sh(
      `${docker} exec ${exitC} env TUIC_TOKEN='${harnessToken}' TUIC_ENTRY=172.30.0.10 TUIC_PORT='${tuicPort}' TUIC_SERVER_CONFIG='${tuicCfgOnExit}' bash -lc 'pkill -f /tmp/tuic-client.json 2>/dev/null || true; bash /docker/tuic-proof-client.sh >/dev/null 2>&1; sleep 2'`,
    );
    failClosedSinksForSocks("11080", "tuic");
    sh(`${docker} exec ${exitC} pkill -f '/tmp/tuic-client.json' 2>/dev/null || true`);
  }
  if (visionCfg) {
    const visionPort = parseVisionTcpPort(visionCfg);
    sh(
      `${docker} exec ${exitC} bash -lc 'pkill -f vision-client.json 2>/dev/null || true; env XRAY_PROOF_TOKEN=${harnessToken} XRAY_ENTRY_TCP=172.30.0.10:${visionPort} XRAY_PORT_WAIT_LOOPS=20 bash /docker/xray-vision-proof.sh >/dev/null 2>&1 || true'`,
    );
    failClosedSinksForSocks("10808", "vision");
    sh(`${docker} exec ${exitC} pkill -f vision-client.json 2>/dev/null || true`);
  }
  if (xrayCfg) {
    const xrayRaw = sh(`${docker} exec ${entry} cat ${xrayCfg}`);
    const xhttpPort = parseXhttpTcpPort(xrayRaw);
    sh(
      `${docker} exec ${exitC} bash -lc 'pkill -f xhttp-client.json 2>/dev/null || true; env XRAY_PROOF_TOKEN=${harnessToken} XRAY_XHTTP_ENTRY_TCP=172.30.0.10:${xhttpPort} bash /docker/xray-xhttp-proof.sh >/dev/null 2>&1 || true'`,
    );
    failClosedSinksForSocks("10810", "xray-xhttp");
    sh(`${docker} exec ${exitC} pkill -f xhttp-client.json 2>/dev/null || true`);
  }
  console.log("early-terminate-check: fail-closed and direct-rule ok");
} finally {
  sh(
    `${docker} exec ${entry} bash /docker/early-terminate-drop-backbone.sh restore 172.30.0.20 '${exitBackbonePorts}' '${entryBackbonePorts}'`,
  );
}

console.log("early-terminate-check: recovery with failover order");
const recoveryOrder = proved.length > 0 ? proved : ["tier5-reverse"];
for (const tier of recoveryOrder) {
  sh(
    `${docker} exec ${entry} env RELAY_E2E_DOCKER=1 bash /docker/early-terminate-force-tier.sh '${tier}' '${entryEtc}' '${stateDir}'`,
  );
  hy2ProofClientWithRetry({ server: hy2Server, hy2User: harnessToken, hy2Pass: harnessToken, obfs: hy2Obfs });
  console.log(`early-terminate-check: recovery tier ${tier} ok`);
}

console.log("early-terminate-check: ok");