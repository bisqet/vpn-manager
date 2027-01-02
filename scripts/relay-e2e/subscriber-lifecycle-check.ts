#!/usr/bin/env bun
/**
 * After api-harness: add/rotate/delete a subscriber on an applied pair via guarded apply only.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { loadEnv } from "../../apps/server/src/env";
import { pairNamespace } from "../../apps/server/src/relay/isolation";
import { applyRelayPair } from "../../apps/server/src/relay/relayApply";
import { buildRelayRenderContext } from "../../apps/server/src/relay/relayRenderContext";
import { hy2EntryRatholePort } from "../../apps/server/src/relay/relayProfilePorts";
import { relayPairConfigSchema } from "../../apps/server/src/relay/types";
import type { RelaySubscriberMutation } from "../../apps/server/src/relay/relaySubscriberDesired";
import { buildSshExecUsingSpawn } from "../../apps/server/src/vpn/sshExec";
import { openE2eDatabase } from "./e2eDb";

const ROOT = join(import.meta.dir, "../..");
const statePath = join(ROOT, "scripts/relay-e2e/fixtures/e2e-harness-state.json");
const EXIT = "relay-e2e-exit-1";
const ENTRY = "relay-e2e-entry-1";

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
    if (process.env[key] === undefined || process.env[key] === "") process.env[key] = val;
  }
}

async function dockerExecOn(container: string, script: string) {
  const proc = Bun.spawn(["docker", "exec", container, "bash", "-lc", script], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const code = await proc.exited;
  const stdout = await new Response(proc.stdout).text();
  const stderr = await new Response(proc.stderr).text();
  return { code, stdout, stderr };
}

async function dockerExec(script: string) {
  return dockerExecOn(EXIT, script);
}

function loadPairRow(pairId: number) {
  const env = loadEnv();
  const db = openE2eDatabase(join(ROOT, "scripts/relay-e2e/.tmp/e2e-api.db"), env.masterKey);
  const row = db
    .query<
      { config_json: string; entry_profile_id: number; exit_profile_id: number },
      [number]
    >("SELECT config_json, entry_profile_id, exit_profile_id FROM relay_pairs WHERE id = ?")
    .get(pairId);
  db.close();
  if (!row) throw new Error(`pair ${pairId} not found`);
  return {
    config: relayPairConfigSchema.parse(JSON.parse(row.config_json)),
    entryProfileId: row.entry_profile_id,
    exitProfileId: row.exit_profile_id,
  };
}

async function entryHy2RatholeUdpPort(pairId: number): Promise<number> {
  const { config, entryProfileId, exitProfileId } = loadPairRow(pairId);
  const renderCtx = config.allocatedPorts
    ? buildRelayRenderContext({
        pairId,
        entryProfileId,
        exitProfileId,
        config,
      })
    : null;
  return hy2EntryRatholePort(config, renderCtx);
}

async function hy2ConfigPathForPair(pairId: number): Promise<string> {
  const pairNs = pairNamespace(pairId);
  const isolated = `/opt/vpn-manager/sidecars/${pairNs}/hy2/config.yaml`;
  const legacy = "/opt/vpn-manager/test-hy2/config.yaml";
  const probe = await dockerExec(`test -f '${isolated}'`);
  return probe.code === 0 ? isolated : legacy;
}

async function hy2SystemdUnit(pairId: number): Promise<string> {
  const pairNs = pairNamespace(pairId);
  const isolated = `test-hy2-${pairNs}.service`;
  const probe = await dockerExec(`test -f '/opt/vpn-manager/sidecars/${pairNs}/hy2/config.yaml'`);
  return probe.code === 0 ? isolated : "test-hy2.service";
}

async function hy2ListenPort(pairId: number): Promise<number> {
  const cfg = await hy2ConfigPathForPair(pairId);
  const { stdout } = await dockerExec(
    `awk '/^listen:/{ sub(/^listen:[[:space:]]*:?/, ""); print; exit }' '${cfg}'`,
  );
  const port = Number.parseInt(stdout.trim(), 10);
  return Number.isFinite(port) && port > 0 ? port : 443;
}

async function waitForLegacyHy2Ready(pairId: number, opts?: { restartHy2?: boolean }): Promise<void> {
  const unit = await hy2SystemdUnit(pairId);
  const listenPort = await hy2ListenPort(pairId);
  const entryPort = await entryHy2RatholeUdpPort(pairId);
  if (opts?.restartHy2 !== false) {
    await dockerExec(`/docker/e2e-restart-sidecar-unit.sh '${unit}'`);
  }
  for (let i = 0; i < 60; i++) {
    const active = await dockerExec(`systemctl is-active '${unit}'`);
    const listen = await dockerExec(`ss -ulnp | grep -qE ':${listenPort}([[:space:]]|$)'`);
    const rathole = await dockerExec("pgrep -x rathole >/dev/null");
    const entryRathole = await dockerExecOn(
      ENTRY,
      `ss -ulnp | grep -qE ':${entryPort}([[:space:]]|$)'`,
    );
    if (
      active.stdout.trim() === "active" &&
      listen.code === 0 &&
      rathole.code === 0 &&
      entryRathole.code === 0
    ) {
      return;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  const diag = await dockerExec("tail -40 /tmp/hy2.log 2>/dev/null; ss -ulnp 2>/dev/null | head -20");
  throw new Error(
    `hy2 not ready after apply (${unit}, exit listen :${listenPort}, entry rathole :${entryPort})\n${diag.stdout}`,
  );
}

async function readHy2ActiveEnterTimestamp(pairId: number): Promise<string> {
  const unit = await hy2SystemdUnit(pairId);
  const r = await dockerExec(`systemctl show -p ActiveEnterTimestamp --value '${unit}'`);
  const ts = r.stdout.trim();
  if (r.code !== 0 || !ts || ts === "n/a") {
    throw new Error(`missing ActiveEnterTimestamp for ${unit}: ${r.stderr || r.stdout}`);
  }
  return ts;
}

async function hy2Obfs(pairId: number): Promise<string> {
  const cfg = await hy2ConfigPathForPair(pairId);
  const { stdout } = await dockerExec(
    `awk '/^obfs:/{o=1} o&&/password:/{print $2; exit}' '${cfg}'`,
  );
  return stdout.trim();
}

async function hy2ProofOnce(token: string, obfs: string, server: string): Promise<boolean> {
  const { code } = await dockerExec(
    `HY2_SERVER='${server}' HY2_TOKEN='${token}' HY2_OBFS='${obfs}' bash /docker/hy2-proof-client.sh`,
  );
  return code === 0;
}

async function applySubscriberMutation(pairId: number, mutation: RelaySubscriberMutation): Promise<void> {
  const env = loadEnv();
  const db = openE2eDatabase(join(ROOT, "scripts/relay-e2e/.tmp/e2e-api.db"), env.masterKey);
  const hy2Before = await readHy2ActiveEnterTimestamp(pairId);
  await applyRelayPair({
    db,
    masterKey: env.masterKey,
    relayPairId: pairId,
    sshExec: buildSshExecUsingSpawn(),
    subscriberApply: { mutation },
  });
  db.close();
  await waitForLegacyHy2Ready(pairId);
  const hy2After = await readHy2ActiveEnterTimestamp(pairId);
  if (hy2After === hy2Before) {
    throw new Error(`subscriber apply did not restart hy2 (${await hy2SystemdUnit(pairId)})`);
  }
  const cfg = await hy2ConfigPathForPair(pairId);
  const proc = await dockerExec(`pgrep -af '${cfg}'`);
  if (proc.code !== 0 || !proc.stdout.includes(cfg)) {
    throw new Error(`no running hysteria for ${cfg} after subscriber apply`);
  }
  const entryPort = await entryHy2RatholeUdpPort(pairId);
  for (let i = 0; i < 45; i++) {
    const port = await dockerExecOn(ENTRY, `ss -ulnp | grep -qE ':${entryPort}([[:space:]]|$)'`);
    if (port.code === 0) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
}

async function hy2ProofViaEntry(pairId: number, token: string, obfs: string): Promise<boolean> {
  const entryPort = await entryHy2RatholeUdpPort(pairId);
  const server = `172.30.0.10:${entryPort}`;
  for (let attempt = 0; attempt < 60; attempt++) {
    if (await hy2ProofOnce(token, obfs, server)) return true;
    await new Promise((r) => setTimeout(r, 1000));
  }
  return false;
}

async function main() {
  loadServerDotenv();
  process.env.RELAY_E2E_LOCAL_XRAY = "1";
  const state = JSON.parse(readFileSync(statePath, "utf8")) as {
    pairId: number;
    subId: number;
    token: string;
  };
  const cookie = readFileSync(join(ROOT, "scripts/relay-e2e/.tmp/e2e-cookie.txt"), "utf8").trim();
  const base = "http://127.0.0.1:3099/api";
  async function api(path: string, init?: RequestInit) {
    const res = await fetch(`${base}${path}`, {
      ...init,
      headers: { cookie, ...(init?.headers ?? {}) },
    });
    const text = await res.text();
    let json: unknown = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* ignore */
    }
    return { res, json, text };
  }

  const entryBoot = await dockerExecOn(ENTRY, "/docker/e2e-relay-activate.sh entry");
  if (entryBoot.code !== 0) {
    throw new Error(`entry relay activate before lifecycle failed: ${entryBoot.stderr || entryBoot.stdout}`);
  }
  const exitBoot = await dockerExec("/docker/e2e-relay-activate.sh exit");
  if (exitBoot.code !== 0) {
    throw new Error(`exit relay activate before lifecycle failed: ${exitBoot.stderr || exitBoot.stdout}`);
  }
  const entryHy2Port = await entryHy2RatholeUdpPort(state.pairId);
  for (let i = 0; i < 60; i++) {
    const port = await dockerExecOn(ENTRY, `ss -ulnp | grep -qE ':${entryHy2Port}([[:space:]]|$)'`);
    if (port.code === 0) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  for (let i = 0; i < 30; i++) {
    const m = await dockerExec("curl -fsS --max-time 2 http://127.0.0.1:18881/ | head -c 20");
    if (m.code === 0 && m.stdout.includes("EXIT")) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  await waitForLegacyHy2Ready(state.pairId, { restartHy2: false });
  const obfs = await hy2Obfs(state.pairId);
  if (!obfs) throw new Error("missing hy2 obfs on exit");

  const entryPort = await entryHy2RatholeUdpPort(state.pairId);
  const originalOk = await hy2ProofViaEntry(state.pairId, state.token, obfs);
  if (!originalOk) {
    const diag = await dockerExec(
      "tail -40 /tmp/hy2-client.log 2>/dev/null; tail -20 /tmp/hy2.log 2>/dev/null",
    );
    throw new Error(
      `original subscriber hy2 proof failed before lifecycle (entry ${entryPort}): ${diag.stdout || diag.stderr}`,
    );
  }

  const addToken = "33333333-3333-4333-8333-333333333333";
  const add = await api(`/relay-pairs/${state.pairId}/subscribers`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ displayName: "Lifecycle-Add", token: addToken }),
  });
  if (!add.res.ok) throw new Error(`add subscriber: ${add.text}`);
  const addedId = (add.json as { id: number }).id;
  await applySubscriberMutation(state.pairId, { kind: "add", subId: addedId });
  const hy2Path = await hy2ConfigPathForPair(state.pairId);
  const tokenPresent = await dockerExec(`grep -qF '${addToken}' '${hy2Path}'`);
  if (tokenPresent.code !== 0) {
    throw new Error("added subscriber token missing from exit hy2 config after apply");
  }
  const exitListen = await hy2ListenPort(state.pairId);
  const directOk = await hy2ProofOnce(addToken, obfs, `127.0.0.1:${exitListen}`);
  if (!directOk) {
    throw new Error(`added subscriber hy2 proof failed on exit :${exitListen} (config/reload)`);
  }
  if (!(await hy2ProofViaEntry(state.pairId, addToken, obfs))) {
    const diag = await dockerExec("tail -40 /tmp/hy2-client.log 2>/dev/null; tail -30 /tmp/hy2.log 2>/dev/null");
    throw new Error(`hy2 proof failed for added subscriber: ${diag.stdout || diag.stderr}`);
  }
  if (!(await hy2ProofViaEntry(state.pairId, state.token, obfs)))
    throw new Error("original subscriber lost access after add");

  const subRow = await api(`/relay-pairs/${state.pairId}/subscribers`);
  if (!subRow.res.ok) throw new Error(`list subscribers: ${subRow.text}`);
  const list = subRow.json as { subscribers?: { id: number; token: string }[] };
  const added = list.subscribers?.find((s) => s.token === addToken);
  if (!added) throw new Error("added subscriber not in list");

  const rotate = await api(`/relay-pairs/${state.pairId}/subscribers/${added.id}/rotate-token`, {
    method: "POST",
  });
  if (!rotate.res.ok) throw new Error(`rotate: ${rotate.text}`);
  const newToken = (rotate.json as { token: string }).token;

  await applySubscriberMutation(state.pairId, {
    kind: "rotate",
    subId: added.id,
    previousToken: addToken,
  });
  if (await hy2ProofViaEntry(state.pairId, addToken, obfs)) throw new Error("old token still works after rotate");
  if (!(await hy2ProofViaEntry(state.pairId, newToken, obfs)))
    throw new Error("rotated token hy2 proof failed");
  if (!(await hy2ProofViaEntry(state.pairId, state.token, obfs)))
    throw new Error("original subscriber lost access after rotate");

  const del = await api(`/relay-pairs/${state.pairId}/subscribers/${added.id}`, { method: "DELETE" });
  if (!del.res.ok) throw new Error(`delete: ${del.text}`);

  await applySubscriberMutation(state.pairId, {
    kind: "remove",
    subId: added.id,
    token: newToken,
    displayName: "Lifecycle-Add",
  });
  if (await hy2ProofViaEntry(state.pairId, newToken, obfs))
    throw new Error("deleted subscriber token still works");
  if (!(await hy2ProofViaEntry(state.pairId, state.token, obfs)))
    throw new Error("original subscriber lost access after delete");

  const pairNs = pairNamespace(state.pairId);
  const entrySync = await dockerExecOn(
    ENTRY,
    `set -euo pipefail
mkdir -p /var/lib/vpn-subs/${pairNs}/incoming /var/lib/vpn-subs/${pairNs}/releases
for bin in /usr/local/bin/vpn-subs-sync-${pairNs} /usr/local/bin/vpn-subs-sync; do
  if [ -x "$bin" ]; then exec "$bin"; fi
done
echo "no entry subs sync script" >&2
exit 1
`,
  );
  if (entrySync.code !== 0) {
    throw new Error(`entry subs sync after lifecycle failed: ${entrySync.stderr || entrySync.stdout}`);
  }

  console.log("subscriber-lifecycle-check OK");
}

if (import.meta.main) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}