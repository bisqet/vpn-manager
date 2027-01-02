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

function swapSniInLink(link: string): string {
  const [base, hash] = link.split("#");
  const qIdx = base.indexOf("?");
  if (qIdx < 0) return link;
  const params = new URLSearchParams(base.slice(qIdx + 1));
  params.set("sni", "wrong-sni443-swapped.example.test");
  return `${base.slice(0, qIdx)}?${params.toString()}${hash !== undefined ? `#${hash}` : ""}`;
}

function stabilizeDockerRelayStack(): void {
  for (const container of ["relay-e2e-entry-1", "relay-e2e-exit-1"]) {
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
  await Bun.sleep(4_000);
  const state = JSON.parse(readFileSync(STATE_PATH, "utf8")) as { pairId: number; token: string };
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

  for (const [link, tag] of [
    [vision443, "vision-443"],
    [visionHigh, "vision-high-port"],
    [tcp443, "tcp-reality-443"],
    [tcpHigh, "tcp-reality-high-port"],
  ] as const) {
    if (!link) throw new Error(`missing subscription link for ${tag}`);
    await xrayHandshake(link, { logTag: tag });
  }

  const swapLink = vision443 ? swapSniInLink(vision443) : null;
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