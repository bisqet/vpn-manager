/**
 * Resolve hysteria2 client target for relay-docker-e2e under exit_only (tiered public
 * hy2 port or legacy rathole :25443) vs early_terminate (entry terminator UDP port).
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { loadEnv } from "../../apps/server/src/env";
import { relayPairConfigSchema } from "../../apps/server/src/relay/types";
import { openE2eDatabase } from "./e2eDb";

const ROOT = join(import.meta.dir, "../..");

export const ENTRY_CONTAINER = "relay-e2e-entry-1";
export const EXIT_CONTAINER = "relay-e2e-exit-1";

export type EntryHy2E2eTarget = {
  earlyTerminate: boolean;
  server: string;
  obfs: string;
  udpPort: string;
};

async function dockerExec(
  container: string,
  script: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(["docker", "exec", container, "bash", "-lc", script], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const code = await proc.exited;
  const stdout = await new Response(proc.stdout).text();
  const stderr = await new Response(proc.stderr).text();
  return { code, stdout, stderr };
}

function loadServerDotenv() {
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

function allocatedEntryHy2Port(pairId: number): number | null {
  loadServerDotenv();
  const dbPath = join(ROOT, "scripts/relay-e2e/.tmp/e2e-api.db");
  if (!existsSync(dbPath)) return null;
  process.env.DATABASE_PATH = dbPath;
  const env = loadEnv();
  const db = openE2eDatabase(dbPath, env.masterKey);
  const row = db
    .query<{ config_json: string }, [number]>("SELECT config_json FROM relay_pairs WHERE id = ?")
    .get(pairId);
  db.close();
  if (!row) return null;
  const config = relayPairConfigSchema.parse(JSON.parse(row.config_json));
  return config.allocatedPorts?.entry?.hy2?.port ?? null;
}

function harnessPairId(): number | null {
  const statePath = join(ROOT, "scripts/relay-e2e/fixtures/e2e-harness-state.json");
  if (!existsSync(statePath)) return null;
  const state = JSON.parse(readFileSync(statePath, "utf8")) as { pairId?: number };
  return state.pairId ?? null;
}

async function parseEntryHy2SidecarTarget(hy2ConfigPath: string): Promise<EntryHy2E2eTarget> {
  const yaml = await dockerExec(ENTRY_CONTAINER, `cat '${hy2ConfigPath.replace(/'/g, "'\\''")}'`);
  const listenMatch = yaml.stdout.match(/^listen:\s*(?::|0\.0\.0\.0:)(\d+)/m);
  const obfsMatch = yaml.stdout.match(/obfs:[\s\S]*?password:\s*(\S+)/m);
  if (!listenMatch?.[1]) throw new Error("early_terminate: could not parse entry hy2 listen port");
  if (!obfsMatch?.[1]) throw new Error("early_terminate: could not parse entry hy2 obfs password");
  const udpPort = listenMatch[1];
  return {
    earlyTerminate: true,
    server: `172.30.0.10:${udpPort}`,
    obfs: obfsMatch[1],
    udpPort,
  };
}

export async function resolveEntryHy2E2eTarget(): Promise<EntryHy2E2eTarget> {
  const hy2Path = await dockerExec(
    ENTRY_CONTAINER,
    `find /opt/vpn-manager/sidecars -path '*/entry/hy2/config.yaml' 2>/dev/null | head -1`,
  );
  const path = hy2Path.stdout.trim();
  if (path) {
    return parseEntryHy2SidecarTarget(path);
  }

  const obfs = await dockerExec(
    EXIT_CONTAINER,
    `awk '/^obfs:/{o=1} o&&/password:/{print $2; exit}' /opt/vpn-manager/test-hy2/config.yaml`,
  );
  const obfsTrim = obfs.stdout.trim();
  if (!obfsTrim) throw new Error("missing hy2 obfs on exit test-hy2");
  const pairId = harnessPairId();
  const allocated = pairId ? allocatedEntryHy2Port(pairId) : null;
  const udpPort = allocated ? String(allocated) : "25443";
  return {
    earlyTerminate: false,
    server: `172.30.0.10:${udpPort}`,
    obfs: obfsTrim,
    udpPort,
  };
}

export async function waitForEntryHy2Udp(target: EntryHy2E2eTarget, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const portRe = `:${target.udpPort}\\\\s`;
  while (Date.now() < deadline) {
    const r = await dockerExec(
      ENTRY_CONTAINER,
      `bash -lc 'ss -ulnp | grep -qE "${portRe}"'`,
    );
    if (r.code === 0) return;
    await Bun.sleep(1000);
  }
  throw new Error(`entry hy2 UDP :${target.udpPort} not ready within ${timeoutMs}ms`);
}

export async function hy2ProofFromExitContainer(opts: {
  server: string;
  obfs: string;
  token: string;
  requireLocalServer: boolean;
}): Promise<boolean> {
  const req = opts.requireLocalServer ? "1" : "0";
  const token = opts.token.replace(/'/g, "'\\''");
  const obfs = opts.obfs.replace(/'/g, "'\\''");
  const server = opts.server.replace(/'/g, "'\\''");
  const r = await dockerExec(
    EXIT_CONTAINER,
    `HY2_REQUIRE_LOCAL_SERVER=${req} HY2_SERVER='${server}' HY2_TOKEN='${token}' HY2_OBFS='${obfs}' bash /docker/hy2-proof-client.sh`,
  );
  return r.code === 0;
}

export async function prepareEarlyTerminateUseChainHy2(): Promise<void> {
  const state = await dockerExec(
    ENTRY_CONTAINER,
    `find /opt/vpn-manager/sidecars -path '*/entry/state.json' 2>/dev/null | head -1`,
  );
  const statePath = state.stdout.trim();
  if (!statePath) return;
  const body = await dockerExec(ENTRY_CONTAINER, `cat '${statePath.replace(/'/g, "'\\''")}'`);
  if (!body.stdout.includes("early_terminate")) return;
  const entryEtc = await dockerExec(
    ENTRY_CONTAINER,
    `dirname "$(find /etc/vpn-relay -name backbone-ladder.json 2>/dev/null | head -1)"`,
  );
  const stateDir = await dockerExec(
    ENTRY_CONTAINER,
    `dirname "$(find /var/lib/vpn-backbone -name state.json 2>/dev/null | head -1)"`,
  );
  const etc = entryEtc.stdout.trim();
  const st = stateDir.stdout.trim();
  if (!etc || etc === "." || !st || st === ".") {
    throw new Error("early_terminate hy2 prep: backbone paths missing on entry");
  }
  const tier = "tier5-reverse";
  const etcQ = etc.replace(/'/g, "'\\''");
  const stQ = st.replace(/'/g, "'\\''");
  const r = await dockerExec(
    ENTRY_CONTAINER,
    `bash /docker/early-terminate-force-tier.sh '${tier}' '${etcQ}' '${stQ}'`,
  );
  if (r.code !== 0) {
    throw new Error(`early_terminate hy2 prep force tier failed: ${r.stderr.slice(0, 800)}`);
  }
}

export async function hy2ProofViaEntryWithTarget(
  target: EntryHy2E2eTarget,
  token: string,
  attempts = 45,
): Promise<boolean> {
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (
      await hy2ProofFromExitContainer({
        server: target.server,
        obfs: target.obfs,
        token,
        requireLocalServer: !target.earlyTerminate,
      })
    ) {
      return true;
    }
    await Bun.sleep(1000);
  }
  return false;
}

if (import.meta.main) {
  resolveEntryHy2E2eTarget()
    .then((t) => {
      console.log(JSON.stringify(t));
    })
    .catch((e) => {
      console.error(e);
      process.exit(1);
    });
}