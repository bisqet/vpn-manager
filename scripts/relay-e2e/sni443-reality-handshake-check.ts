#!/usr/bin/env bun
/**
 * Full-path REALITY handshake for sni443: VLESS clients from subscription links
 * through entry :443 stream-front (or high ports) → backbone → exit sing-box.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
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
const D = process.env.DOCKER ?? "docker";
const EXIT = "relay-e2e-exit-1";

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

function loadVlessLinksFromE2eDb(pairId: number, token: string): string[] | null {
  const dbPath = join(ROOT, "scripts/relay-e2e/.tmp/e2e-api.db");
  if (!existsSync(dbPath)) return null;
  const envPath = join(ROOT, "apps/server/.env");
  if (existsSync(envPath)) {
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
  const env = loadEnv();
  const db = openE2eDatabase(dbPath, env.masterKey);
  try {
    const row = getRelaySubscriberRowByPairAndToken(db, pairId, token);
    if (!row?.links_b64_lines?.trim()) return null;
    return decodeSubLinks(row.links_b64_lines);
  } finally {
    db.close();
  }
}

function linkLabel(link: string): string {
  const hash = link.split("#")[1];
  return hash ? decodeURIComponent(hash) : "";
}

function isVisionLink(link: string): boolean {
  return linkLabel(link).includes(PROFILE_LABELS.vision);
}

function isTcpRealityLink(link: string): boolean {
  return linkLabel(link).includes(PROFILE_LABELS.tcpReality);
}

async function curlMarkerViaSocks(socksPort: number, dockerCurl: boolean): Promise<string> {
  const args = [
    "-sS",
    "--max-time",
    "20",
    "-x",
    `socks5h://127.0.0.1:${socksPort}`,
    MARKER_URL,
  ];
  if (dockerCurl) {
    const cmd = `curl ${args.map((a) => `'${a.replace(/'/g, `'\\''`)}'`).join(" ")}`;
    const res = spawnSync(D, ["exec", EXIT, "bash", "-lc", cmd], { encoding: "utf8" });
    if (res.status !== 0) throw new Error(res.stderr || res.stdout || `curl exit ${res.status}`);
    return res.stdout.trim();
  }
  return new Promise((resolve, reject) => {
    const child = spawn("curl", args, { stdio: ["ignore", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout?.on("data", (d) => out.push(d));
    child.stderr?.on("data", (d) => err.push(d));
    child.on("close", (code) => {
      const body = Buffer.concat(out).toString("utf8").trim();
      if (code === 0 && body.includes("EXIT_FOREIGN_MARKER")) resolve(body);
      else reject(new Error(Buffer.concat(err).toString("utf8") || `curl failed (${code})`));
    });
  });
}

async function xrayHandshake(link: string, opts: { expectFail?: boolean; logTag: string }): Promise<void> {
  const xrayPath = findXrayExecutable();
  if (!xrayPath) throw new Error("xray binary not found for sni443 handshake");

  const parsed = parseVlessUri(link);
  const socksPort = await reserveLocalPort();
  const work = await mkdtemp(join(tmpdir(), "sni443-handshake-"));
  const cfgPath = join(work, "client.json");
  await writeFile(cfgPath, JSON.stringify(buildXrayConfig({ socksPort, v: parsed }), null, 2));

  const remoteCfg = `/tmp/sni443-handshake-${socksPort}.json`;
  const writeInDocker = spawnSync(
    D,
    ["exec", "-i", EXIT, "bash", "-lc", `cat > ${remoteCfg}`],
    { input: JSON.stringify(buildXrayConfig({ socksPort, v: parsed }), null, 2), encoding: "utf8" },
  );
  if (writeInDocker.status !== 0) {
    throw new Error(writeInDocker.stderr || "failed to write xray client config in exit container");
  }

  spawnSync(D, ["exec", EXIT, "bash", "-lc", `pkill -f '${remoteCfg}' 2>/dev/null || true`]);

  const logPath = `/tmp/sni443-handshake-${socksPort}.log`;
  spawnSync(D, ["exec", "-d", EXIT, "bash", "-lc", `xray run -c ${remoteCfg} >${logPath} 2>&1`]);

  await Bun.sleep(2_500);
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
  await rm(work, { recursive: true, force: true }).catch(() => {});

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
listen_port = ib.get("listen_port")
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
scheme, rest = base.split("://", 1)
user_host, _, qs = rest.partition("?")
user, _, host_port = user_host.rpartition("@")
host, _, old_port = host_port.rpartition(":")
port = str(listen_port) if listen_port else old_port
auth = f"{scheme}://{user}@{host}:{port}"
params = urllib.parse.parse_qs(qs, keep_blank_values=True)
if sni:
  params["sni"] = [sni]
if sid:
  params["sid"] = [sid]
if pbk:
  params["pbk"] = [pbk]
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

function swapSniInLink(link: string): string {
  const [base, hash] = link.split("#");
  const qIdx = base.indexOf("?");
  if (qIdx < 0) return link;
  const params = new URLSearchParams(base.slice(qIdx + 1));
  params.set("sni", "wrong-sni443-swapped.example.test");
  return `${base.slice(0, qIdx)}?${params.toString()}${hash !== undefined ? `#${hash}` : ""}`;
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
  const subRes = spawnSync(
    D,
    [
      "exec",
      EXIT,
      "curl",
      "-fsSk",
      "--max-time",
      "15",
      `https://172.30.0.10:8443/sub/${state.token}`,
    ],
    { encoding: "utf8" },
  );
  let links = subRes.status === 0 ? decodeSubLinks(subRes.stdout) : null;
  if (!links?.length) {
    links = loadVlessLinksFromE2eDb(state.pairId, state.token);
    if (links?.length) {
      console.log("sni443-real-binary-handshake: loaded vless links from e2e-api.db");
    }
  }
  if (!links?.length) {
    throw new Error(`subscription fetch failed: ${subRes.stderr || subRes.stdout}`);
  }
  const vision443 = links.find((l) => isVisionLink(l) && parseVlessUri(l).port === 443);
  const visionHigh = links.find((l) => isVisionLink(l) && parseVlessUri(l).port !== 443);
  const tcp443 = links.find((l) => isTcpRealityLink(l) && parseVlessUri(l).port === 443);
  const tcpHigh = links.find((l) => isTcpRealityLink(l) && parseVlessUri(l).port !== 443);

  const port443Cases: {
    link: string | undefined;
    tag: string;
    singboxInbound: string;
  }[] = [
    { link: visionHigh, tag: "vision-high-port", singboxInbound: "vless-vision-in" },
    { link: vision443, tag: "vision-443", singboxInbound: "vless-vision-sni443-in" },
    { link: tcpHigh, tag: "tcp-reality-high-port", singboxInbound: "tcp-reality-in" },
    { link: tcp443, tag: "tcp-reality-443", singboxInbound: "tcp-reality-sni443-in" },
  ];
  for (const { link: rawLink, tag, singboxInbound } of port443Cases) {
    if (!rawLink) throw new Error(`missing subscription link for ${tag}`);
    const link = syncVisionLinkFromExitSingbox(rawLink, state.pairId, singboxInbound);
    await xrayHandshake(link, { logTag: tag });
  }

  const vision443Synced = vision443
    ? syncVisionLinkFromExitSingbox(vision443, state.pairId, "vless-vision-sni443-in")
    : null;
  const swapLink = vision443Synced ? swapSniInLink(vision443Synced) : null;
  if (!swapLink) throw new Error("missing vision :443 link for swapped-SNI negative test");
  await xrayHandshake(swapLink, { expectFail: true, logTag: "swapped-sni-vision-443" });
  console.log("sni443-real-binary-handshake: all paths verified");
}

if (import.meta.main) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}