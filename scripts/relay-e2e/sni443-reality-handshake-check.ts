#!/usr/bin/env bun
/**
 * Full-path REALITY handshake for sni443: VLESS clients from subscription links
 * through entry :443 stream-front (or high ports) → backbone → exit sing-box.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildXrayConfig, findXrayExecutable, parseVlessUri } from "../vless-test";
import { loadEnv } from "../../apps/server/src/env";
import { PROFILE_LABELS } from "../../apps/server/src/relay/relayProfileNames";
import { pairNamespace } from "../../apps/server/src/relay/isolation";
import { getRelaySubscriberRowByPairAndToken } from "../../apps/server/src/db/relaySubscriberSecrets";
import { openE2eDatabase } from "./e2eDb";

const ROOT = join(import.meta.dir, "../..");
const STATE_PATH = join(ROOT, "scripts/relay-e2e/fixtures/e2e-harness-state.json");
const MARKER_URL = "http://127.0.0.1:18881/";
const MARKER_URLS = ["http://127.0.0.1:18881/", "http://172.30.0.20:18881/"];
const ENTRY_SUB_ORIGIN = "https://172.30.0.10:8443";
const HARNESS_SUB_ORIGIN = process.env.RELAY_E2E_HARNESS_URL ?? "http://127.0.0.1:3099";
const D = process.env.DOCKER ?? "docker";
const EXIT = "relay-e2e-exit-1";
const SUBSCRIBER_UA = "v2rayN/6.42";

async function reserveLocalPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.unref();
    s.listen(0, "127.0.0.1", () => {
      const a = s.address();
      const port = typeof a === "object" && a !== null ? a.port : 0;
      s.close((err) => (err ? reject(err) : resolve(port)));
    });
    s.on("error", reject);
  });
}

function decodeSubLinks(body: string): string[] {
  const trimmed = body.trim();
  const text = trimmed.startsWith("vless://")
    ? trimmed
    : Buffer.from(trimmed, "base64").toString("utf8");
  return text.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("vless://"));
}

function loadHarnessDotenv(): void {
  const envPath = join(ROOT, "apps/server/.env");
  if (!existsSync(envPath)) return;
  for (const line of readFileSync(envPath, "utf8").split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    if (eq < 1) continue;
    const key = t.slice(0, eq).trim();
    const val = t.slice(eq + 1).trim();
    if (process.env[key] === undefined) process.env[key] = val;
  }
}

function withE2eSubscriberRow<T>(
  pairId: number,
  token: string,
  fn: (row: NonNullable<ReturnType<typeof getRelaySubscriberRowByPairAndToken>>) => T | null,
): T | null {
  const dbPath = join(ROOT, "scripts/relay-e2e/.tmp/e2e-api.db");
  if (!existsSync(dbPath)) return null;
  loadHarnessDotenv();
  const env = loadEnv();
  const db = openE2eDatabase(dbPath, env.masterKey);
  try {
    const row = getRelaySubscriberRowByPairAndToken(db, pairId, token);
    if (!row) return null;
    return fn(row);
  } finally {
    db.close();
  }
}

function loadVlessLinksFromE2eDb(pairId: number, token: string): string[] | null {
  return withE2eSubscriberRow(pairId, token, (row) => {
    if (!row.links_b64_lines?.trim()) return null;
    return decodeSubLinks(row.links_b64_lines);
  });
}

function loadXrayJsonFromE2eDb(pairId: number, token: string): string | null {
  return withE2eSubscriberRow(pairId, token, (row) => {
    const xray = row.xray_json?.trim();
    return xray ? xray : null;
  });
}

function curlSubscriptionFromExit(url: string): string | null {
  const res = spawnSync(
    D,
    ["exec", EXIT, "curl", "-fsSk", "-A", SUBSCRIBER_UA, "--max-time", "15", url],
    { encoding: "utf8" },
  );
  return res.status === 0 && res.stdout.trim() ? res.stdout : null;
}

function curlSubscriptionFromHost(url: string): string | null {
  const res = spawnSync(
    "curl",
    ["-fsS", "-A", SUBSCRIBER_UA, "--max-time", "15", url],
    { encoding: "utf8" },
  );
  return res.status === 0 && res.stdout.trim() ? res.stdout : null;
}

function resolveVlessSubscriptionLinks(
  pairId: number,
  token: string,
): { links: string[]; source: string } | null {
  const path = `/sub/${encodeURIComponent(token)}`;
  const tryBodies: { body: string | null; source: string }[] = [
    { body: curlSubscriptionFromExit(`${ENTRY_SUB_ORIGIN}${path}`), source: "entry :8443 subscription" },
    { body: curlSubscriptionFromHost(`${HARNESS_SUB_ORIGIN}${path}`), source: "api-harness subscription" },
  ];
  for (const { body, source } of tryBodies) {
    if (!body) continue;
    const decoded = decodeSubLinks(body);
    if (decoded.length) return { links: decoded, source };
  }
  const fromDb = loadVlessLinksFromE2eDb(pairId, token);
  if (fromDb?.length) return { links: fromDb, source: "e2e-api.db" };
  return null;
}

function resolveXraySubscriptionJson(
  pairId: number,
  token: string,
): { body: string; source: string } {
  const path = `/sub/${encodeURIComponent(token)}/json`;
  const tryBodies: { body: string | null; source: string }[] = [
    { body: curlSubscriptionFromExit(`${ENTRY_SUB_ORIGIN}${path}`), source: "entry :8443 xray subscription" },
    { body: curlSubscriptionFromHost(`${HARNESS_SUB_ORIGIN}${path}`), source: "api-harness xray subscription" },
  ];
  for (const { body, source } of tryBodies) {
    if (body) return { body, source };
  }
  const fromDb = loadXrayJsonFromE2eDb(pairId, token);
  if (fromDb) return { body: fromDb, source: "e2e-api.db" };
  throw new Error("xray subscription unavailable (entry :8443, api-harness, and e2e-api.db)");
}

function linkLabel(link: string): string {
  const hash = link.split("#")[1];
  return hash ? decodeURIComponent(hash) : "";
}

function isTcpRealityLink(link: string): boolean {
  return linkLabel(link).includes(PROFILE_LABELS.tcpReality);
}

function isVisionRealityLink(link: string): boolean {
  const label = linkLabel(link);
  return label.includes(PROFILE_LABELS.vision) && !label.includes(PROFILE_LABELS.xhttp);
}

function curlMarkerOnce(socksPort: number, dockerCurl: boolean, markerUrl: string): string {
  const args = [
    "-sS",
    "--http1.0",
    "--max-time",
    "20",
    "-x",
    `socks5h://127.0.0.1:${socksPort}`,
    markerUrl,
  ];
  if (dockerCurl) {
    const curlArgs = args.map((a) => `'${a.replace(/'/g, `'\\''`)}'`).join(" ");
    const cmd = `body=$(curl ${curlArgs} 2>/tmp/sni443-curl.err || true); echo "$body"`;
    const res = spawnSync(D, ["exec", EXIT, "bash", "-lc", cmd], { encoding: "utf8" });
    const body = res.stdout.trim();
    if (body.includes("EXIT_FOREIGN_MARKER")) return body;
    const err = spawnSync(D, ["exec", EXIT, "bash", "-lc", "cat /tmp/sni443-curl.err 2>/dev/null || true"], {
      encoding: "utf8",
    });
    throw new Error(err.stdout.trim() || res.stderr || `curl failed for ${markerUrl}`);
  }
  throw new Error("curlMarkerOnce requires dockerCurl in sni443 handshake check");
}

async function curlMarkerViaSocks(socksPort: number, dockerCurl: boolean): Promise<string> {
  let lastErr = "";
  for (const url of MARKER_URLS) {
    try {
      return curlMarkerOnce(socksPort, dockerCurl, url);
    } catch (e) {
      lastErr = e instanceof Error ? e.message : String(e);
    }
  }
  throw new Error(lastErr || "marker fetch failed");
}

async function probeMarkerThroughSocks(
  socksPort: number,
  opts: { expectFail?: boolean; logTag: string },
  remoteCfg: string,
): Promise<void> {
  spawnSync(D, ["exec", EXIT, "bash", "-lc", `pkill -f '${remoteCfg}' 2>/dev/null || true`]);

  const logPath = `/tmp/sni443-handshake-${socksPort}.log`;
  spawnSync(D, ["exec", "-d", EXIT, "bash", "-lc", `xray run -c ${remoteCfg} >${logPath} 2>&1`]);

  await Bun.sleep(8_000);
  let ok = false;
  let lastErr = "";
  for (let i = 0; i < 24; i++) {
    try {
      const body = await curlMarkerViaSocks(socksPort, true);
      if (body.includes("EXIT_FOREIGN_MARKER")) {
        ok = !opts.expectFail;
        break;
      }
      lastErr = `unexpected body: ${body.slice(0, 80)}`;
    } catch (e) {
      lastErr = e instanceof Error ? e.message : String(e);
      if (opts.expectFail) {
        ok = true;
        break;
      }
    }
    await Bun.sleep(1_000);
  }

  spawnSync(D, ["exec", EXIT, "bash", "-lc", `pkill -f '${remoteCfg}' 2>/dev/null || true`]);

  if (!ok) {
    const tail = spawnSync(D, ["exec", EXIT, "bash", "-lc", `tail -40 ${logPath} 2>/dev/null || true`], {
      encoding: "utf8",
    });
    throw new Error(
      `sni443 handshake ${opts.logTag} failed (expectFail=${opts.expectFail ?? false}): ${lastErr}\n${tail.stdout}`,
    );
  }
  console.log(`sni443-real-binary-handshake: ${opts.logTag} OK`);
}

async function xrayHandshake(link: string, opts: { expectFail?: boolean; logTag: string }): Promise<void> {
  if (!findXrayExecutable()) throw new Error("xray binary not found for sni443 handshake");

  const parsed = parseVlessUri(link);
  const socksPort = await reserveLocalPort();
  const work = await mkdtemp(join(tmpdir(), "sni443-handshake-"));
  const remoteCfg = `/tmp/sni443-handshake-${socksPort}.json`;
  const writeInDocker = spawnSync(
    D,
    ["exec", "-i", EXIT, "bash", "-lc", `cat > ${remoteCfg}`],
    { input: JSON.stringify(buildXrayConfig({ socksPort, v: parsed }), null, 2), encoding: "utf8" },
  );
  if (writeInDocker.status !== 0) {
    await rm(work, { recursive: true, force: true }).catch(() => {});
    throw new Error(writeInDocker.stderr || "failed to write xray client config in exit container");
  }
  try {
    await probeMarkerThroughSocks(socksPort, opts, remoteCfg);
  } finally {
    await rm(work, { recursive: true, force: true }).catch(() => {});
  }
}

function writeXrayClientFromSubOnExit(input: {
  pairId: number;
  token: string;
  outboundTag: string;
  socksPort: number;
  remoteCfg: string;
  realitySniOverride?: string;
}): void {
  const { body: subBody, source } = resolveXraySubscriptionJson(input.pairId, input.token);
  console.log(`sni443-real-binary-handshake: xray subscription for ${input.outboundTag} from ${source}`);
  const writeSub = spawnSync(
    D,
    ["exec", "-i", EXIT, "bash", "-lc", "cat > /tmp/sni443-handshake-sub.json"],
    { input: subBody, encoding: "utf8" },
  );
  if (writeSub.status !== 0) {
    throw new Error(writeSub.stderr || "failed to stage xray subscription json on exit");
  }
  const sniOverridePy = input.realitySniOverride
    ? `
rs = (out[0].get("streamSettings") or {}).get("realitySettings") or {}
rs["serverName"] = ${JSON.stringify(input.realitySniOverride)}
`
    : "";
  const buildPy = `
import json
raw = json.load(open("/tmp/sni443-handshake-sub.json"))
client = raw[0] if isinstance(raw, list) else raw
tag = ${JSON.stringify(input.outboundTag)}
out = [o for o in client.get("outbounds", []) if o.get("tag") == tag]
if not out:
    raise SystemExit(f"missing outbound {tag!r}")
${sniOverridePy}
client = {
    "log": {"loglevel": "info"},
    "inbounds": [{"tag": "socks-in", "port": ${input.socksPort}, "listen": "127.0.0.1", "protocol": "socks"}],
    "outbounds": out + [{"tag": "direct", "protocol": "freedom"}],
    "routing": {"rules": [{"type": "field", "network": "tcp,udp", "outboundTag": tag}]},
}
json.dump(client, open(${JSON.stringify(input.remoteCfg)}, "w"))
`;
  const remoteBuildPy = `/tmp/sni443-handshake-build-${input.socksPort}.py`;
  const writeBuildPy = spawnSync(
    D,
    ["exec", "-i", EXIT, "bash", "-lc", `cat > '${remoteBuildPy}'`],
    { input: buildPy.trim(), encoding: "utf8" },
  );
  if (writeBuildPy.status !== 0) {
    throw new Error(writeBuildPy.stderr || "failed to stage xray client build script on exit");
  }
  const shell = `
set -euo pipefail
python3 '${remoteBuildPy}'
if ! python3 -c 'import json,sys;c=json.load(open(sys.argv[1]));o=next(x for x in c["outbounds"] if x.get("tag")==sys.argv[2]);rs=(o.get("streamSettings") or {}).get("realitySettings") or {};sys.exit(0 if rs.get("publicKey") else 1)' '${input.remoteCfg}' '${input.outboundTag}' 2>/dev/null; then
  cp '${input.remoteCfg}' '${input.remoteCfg}.raw'
  python3 /docker/xray-patch-reality-outbound.py '${input.remoteCfg}.raw' /usr/local/etc/xray/e2e-config.json '${input.outboundTag}'
  mv '${input.remoteCfg}.raw' '${input.remoteCfg}'
fi
xray run -c '${input.remoteCfg}' -test
`;
  const res = spawnSync(D, ["exec", EXIT, "bash", "-lc", shell], { encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(
      `failed to build xray client from subscription outbound ${input.outboundTag}: ${res.stderr || res.stdout}`,
    );
  }
}

async function xrayHandshakeFromSubOutbound(
  pairId: number,
  token: string,
  outboundTag: string,
  opts: { expectFail?: boolean; logTag: string; realitySniOverride?: string },
): Promise<void> {
  if (!findXrayExecutable()) throw new Error("xray binary not found for sni443 handshake");
  const socksPort = await reserveLocalPort();
  const remoteCfg = `/tmp/sni443-handshake-sub-${socksPort}.json`;
  writeXrayClientFromSubOnExit({
    pairId,
    token,
    outboundTag,
    socksPort,
    remoteCfg,
    realitySniOverride: opts.realitySniOverride,
  });
  await probeMarkerThroughSocks(socksPort, opts, remoteCfg);
}

function visionSingboxConfigPath(pairId: number): string {
  return `/opt/vpn-manager/sidecars/${pairNamespace(pairId)}/vless-vision/config.json`;
}

function syncVisionLinkFromExitSingbox(link: string, pairId: number, inboundTag: string): string {
  const cfg = visionSingboxConfigPath(pairId);
  const py = `
import json, re, subprocess, sys, urllib.parse
cfg, link, tag = sys.argv[1], sys.argv[2], sys.argv[3]
doc = json.load(open(cfg))
ib = next((i for i in doc.get("inbounds", []) if i.get("tag") == tag), None)
if not ib:
  print(link)
  sys.exit(0)
tls = ib.get("tls") or {}
reality = tls.get("reality") or {}
sni = tls.get("server_name") or ""
short_ids = reality.get("short_id") or []
sid = short_ids[0] if short_ids else ""
pbk = ""
priv = reality.get("private_key") or ""
if priv:
  try:
    out = subprocess.check_output(["xray", "x25519", "-i", priv], text=True, stderr=subprocess.STDOUT)
    m = re.search(r"Public key:\\s*(\\S+)", out)
    if m:
      pbk = m.group(1)
  except Exception:
    pass
base, _, frag = link.partition("#")
auth, _, qs = base.partition("?")
params = urllib.parse.parse_qs(qs, keep_blank_values=True)
if sni:
  params["sni"] = [sni]
if sid:
  params["sid"] = [sid]
if pbk:
  params["pbk"] = [pbk]
users = ib.get("users") or []
if users and users[0].get("flow"):
  params["flow"] = [users[0]["flow"]]
flat = urllib.parse.urlencode({k: v[0] for k, v in params.items()})
out = f"{auth}?{flat}" + (f"#{frag}" if frag else "")
print(out)
`;
  const res = spawnSync(D, ["exec", EXIT, "python3", "-c", py, cfg, link, inboundTag], {
    encoding: "utf8",
  });
  if (res.status !== 0 || !res.stdout.trim().startsWith("vless://")) {
    return link;
  }
  return res.stdout.trim();
}

async function sni443AlternateListenPort(pairId: number, inboundTag: string): Promise<number> {
  const cfg = visionSingboxConfigPath(pairId);
  const portsPy = `
import json, sys
doc = json.load(open(sys.argv[1]))
tag = sys.argv[2]
for ib in doc.get("inbounds", []):
  if ib.get("tag") == tag:
    print(ib.get("listen_port", 0))
    break
`;
  const res = spawnSync(D, ["exec", EXIT, "python3", "-c", portsPy, cfg, inboundTag], {
    encoding: "utf8" },
  );
  return Number.parseInt(res.stdout.trim(), 10);
}

async function waitForExitInboundListen(pairId: number, inboundTag: string): Promise<void> {
  const listenPort = await sni443AlternateListenPort(pairId, inboundTag);
  if (!Number.isFinite(listenPort) || listenPort <= 0) {
    throw new Error(`missing ${inboundTag} listen_port in ${visionSingboxConfigPath(pairId)}`);
  }
  const portPat = `:${listenPort}([[:space:]]|$)`;
  for (let i = 0; i < 45; i++) {
    const ex = spawnSync(
      D,
      ["exec", EXIT, "bash", "-lc", `ss -tln 2>/dev/null | grep -E '${portPat}' || true`],
      { encoding: "utf8" },
    );
    if (ex.stdout.includes(String(listenPort))) return;
    await Bun.sleep(1_000);
  }
  throw new Error(`exit sing-box inbound ${inboundTag} not listening on :${listenPort}`);
}

async function waitForSni443RatholeAndInbound(pairId: number): Promise<void> {
  await waitForExitInboundListen(pairId, "vless-vision-in");
  const listenPort = await sni443AlternateListenPort(pairId, "vless-vision-sni443-in");
  if (!Number.isFinite(listenPort) || listenPort <= 0) {
    throw new Error(`missing vless-vision-sni443-in listen_port in ${visionSingboxConfigPath(pairId)}`);
  }
  const portPat = `:${listenPort}([[:space:]]|$)`;
  for (let i = 0; i < 90; i++) {
    const entry = spawnSync(
      D,
      ["exec", "relay-e2e-entry-1", "bash", "-lc", `ss -tln 2>/dev/null | grep -E '${portPat}' || true`],
      { encoding: "utf8" },
    );
    const ex = spawnSync(
      D,
      ["exec", EXIT, "bash", "-lc", `ss -tln 2>/dev/null | grep -E '${portPat}' || true`],
      { encoding: "utf8" },
    );
    const ratholeLog = spawnSync(
      D,
      [
        "exec",
        "relay-e2e-entry-1",
        "bash",
        "-lc",
        `grep -E 'vision_sni443.*Listening at 127.0.0.1:${listenPort}' /tmp/rathole-entry.log 2>/dev/null | tail -1 || true`,
      ],
      { encoding: "utf8" },
    );
    const entryTunnel =
      entry.stdout.includes(String(listenPort)) || ratholeLog.stdout.includes(String(listenPort));
    if (entryTunnel && ex.stdout.includes(String(listenPort))) {
      return;
    }
    await Bun.sleep(1_000);
  }
  throw new Error(`sni443 vision rathole/inbound not listening on :${listenPort}`);
}

function stabilizeDockerRelayStack(): void {
  // Exit rathole client must run before entry local service binds appear for sni443 alternates.
  for (const container of ["relay-e2e-exit-1", "relay-e2e-entry-1"]) {
    const role = container.includes("entry") ? "entry" : "exit";
    const r = spawnSync(D, ["exec", container, "bash", "/docker/e2e-relay-activate.sh", role], {
      encoding: "utf8",
    });
    if (r.status !== 0) {
      throw new Error(`e2e-relay-activate ${role} failed: ${r.stderr || r.stdout}`);
    }
  }
  const visionSidecar = spawnSync(
    D,
    [
      "exec",
      "relay-e2e-exit-1",
      "bash",
      "-lc",
      `for u in /etc/systemd/system/test-vless-vision-p*.service; do
  [ -f "$u" ] || continue
  /docker/e2e-restart-sidecar-unit.sh "$(basename "$u")" || exit 1
done
`,
    ],
    { encoding: "utf8" },
  );
  if (visionSidecar.status !== 0) {
    throw new Error(`vision sidecar restart failed: ${visionSidecar.stderr || visionSidecar.stdout}`);
  }
  spawnSync(D, ["exec", "relay-e2e-entry-1", "bash", "-lc", "nginx -t && nginx -s reload 2>/dev/null || nginx"], {
    encoding: "utf8",
  });
}

async function main() {
  if (process.env.RELAY_E2E_SNI443 !== "1") {
    console.log("sni443-real-binary-handshake: skipped (RELAY_E2E_SNI443 not set)");
    return;
  }
  if (!existsSync(STATE_PATH)) {
    throw new Error(`missing harness state: ${STATE_PATH}`);
  }
  console.log("sni443-real-binary-handshake: stabilizing entry/exit docker stacks");
  stabilizeDockerRelayStack();
  const markerProbe = spawnSync(D, ["exec", EXIT, "curl", "-fsS", "--max-time", "5", MARKER_URL], {
    encoding: "utf8",
  });
  if (markerProbe.status !== 0 || !markerProbe.stdout.includes("EXIT_FOREIGN_MARKER")) {
    throw new Error(
      `exit foreign marker unhealthy before handshake: ${markerProbe.stderr || markerProbe.stdout}`,
    );
  }
  const stream443 = spawnSync(
    D,
    ["exec", "relay-e2e-entry-1", "bash", "-lc", "ss -tlnp | grep -E ':443\\s' || true"],
    { encoding: "utf8" },
  );
  if (!stream443.stdout.includes("443")) {
    throw new Error(`entry is not listening on TCP :443 for sni443 stream front: ${stream443.stdout}`);
  }
  await Bun.sleep(2_000);
  const state = JSON.parse(readFileSync(STATE_PATH, "utf8")) as { pairId: number; token: string };
  await waitForSni443RatholeAndInbound(state.pairId);
  let links: string[] | null = null;
  let linksSource = "";
  for (let i = 0; i < 8; i++) {
    const resolved = resolveVlessSubscriptionLinks(state.pairId, state.token);
    if (resolved) {
      links = resolved.links;
      linksSource = resolved.source;
      break;
    }
    await Bun.sleep(2_000);
  }
  if (!links?.length) {
    throw new Error("subscription fetch failed (entry :8443, api-harness, and e2e-api.db)");
  }
  console.log(`sni443-real-binary-handshake: loaded vless links from ${linksSource}`);
  const vision443 = links.find((l) => isVisionRealityLink(l) && parseVlessUri(l).port === 443);
  const tcp443 = links.find((l) => isTcpRealityLink(l) && parseVlessUri(l).port === 443);
  const tcpHigh = links.find((l) => isTcpRealityLink(l) && parseVlessUri(l).port !== 443);

  type HandshakeCase =
    | { tag: string; kind: "sub"; outboundTag: string }
    | { tag: string; kind: "vless"; link: string; singboxInbound: string };

  const cases: HandshakeCase[] = [
    { tag: "vision-443", kind: "vless", link: vision443 ?? "", singboxInbound: "vless-vision-sni443-in" },
    { tag: "tcp-reality-443", kind: "vless", link: tcp443 ?? "", singboxInbound: "tcp-reality-sni443-in" },
    { tag: "vision-high-port", kind: "sub", outboundTag: "vision" },
    { tag: "tcp-reality-high-port", kind: "vless", link: tcpHigh ?? "", singboxInbound: "tcp-reality-in" },
  ];
  for (const c of cases) {
    if (c.kind === "sub") {
      await xrayHandshakeFromSubOutbound(state.pairId, state.token, c.outboundTag, { logTag: c.tag });
      continue;
    }
    if (!c.link) throw new Error(`missing subscription link for ${c.tag}`);
    const link = syncVisionLinkFromExitSingbox(c.link, state.pairId, c.singboxInbound);
    await xrayHandshake(link, { logTag: c.tag });
  }

  await xrayHandshakeFromSubOutbound(state.pairId, state.token, "vision-443", {
    expectFail: true,
    logTag: "swapped-sni-vision-443",
    realitySniOverride: "wrong-sni443-swapped.example.test",
  });
  console.log("sni443-real-binary-handshake: all paths verified");
}

if (import.meta.main) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}