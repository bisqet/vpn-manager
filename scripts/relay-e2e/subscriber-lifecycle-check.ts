#!/usr/bin/env bun
/**
 * After api-harness: add/rotate/delete a subscriber on an applied pair via guarded apply only.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { loadEnv } from "../../apps/server/src/env";
import { pairNamespace } from "../../apps/server/src/relay/isolation";
import { applyRelayPair } from "../../apps/server/src/relay/relayApply";
import type { RelaySubscriberMutation } from "../../apps/server/src/relay/relaySubscriberDesired";
import { buildSshExecUsingSpawn } from "../../apps/server/src/vpn/sshExec";
import { openE2eDatabase } from "./e2eDb";

const ROOT = join(import.meta.dir, "../..");
const statePath = join(ROOT, "scripts/relay-e2e/fixtures/e2e-harness-state.json");
const EXIT = "relay-e2e-exit-1";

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

async function dockerExec(script: string) {
  const proc = Bun.spawn(["docker", "exec", EXIT, "bash", "-lc", script], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const code = await proc.exited;
  const stdout = await new Response(proc.stdout).text();
  const stderr = await new Response(proc.stderr).text();
  return { code, stdout, stderr };
}

async function hy2ConfigPathForPair(pairId: number): Promise<string> {
  const pairNs = pairNamespace(pairId);
  const isolated = `/opt/vpn-manager/sidecars/${pairNs}/hy2/config.yaml`;
  const legacy = "/opt/vpn-manager/test-hy2/config.yaml";
  const probe = await dockerExec(`test -f '${isolated}'`);
  return probe.code === 0 ? isolated : legacy;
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

async function syncIsolatedHy2ToLegacyE2e(pairId: number): Promise<boolean> {
  const pairNs = pairNamespace(pairId);
  const isolated = `/opt/vpn-manager/sidecars/${pairNs}/hy2/config.yaml`;
  const isolatedDir = `/opt/vpn-manager/sidecars/${pairNs}/hy2`;
  const hasIsolated = (await dockerExec(`test -f '${isolated}'`)).code === 0;
  if (!hasIsolated) return false;
  // Docker rathole fixtures still forward to legacy :443 HY2; mirror isolated subscriber auth there.
  await dockerExec(`
set -euo pipefail
mkdir -p /opt/vpn-manager/test-hy2
for f in tls.crt tls.key; do
  if [ -f '${isolatedDir}/'"'$f'"' ]; then cp -f '${isolatedDir}/'"'$f'"' "/opt/vpn-manager/test-hy2/$f"; fi
done
cp -f '${isolated}' /opt/vpn-manager/test-hy2/config.yaml
sed -i 's|${isolatedDir}/|/opt/vpn-manager/test-hy2/|g' /opt/vpn-manager/test-hy2/config.yaml
grep -q '^listen:' /opt/vpn-manager/test-hy2/config.yaml && sed -i 's/^listen: .*/listen: :443/' /opt/vpn-manager/test-hy2/config.yaml
`);
  return true;
}

async function applySubscriberMutationAndRestartHy2(
  pairId: number,
  mutation: RelaySubscriberMutation,
): Promise<void> {
  const env = loadEnv();
  const db = openE2eDatabase(join(ROOT, "scripts/relay-e2e/.tmp/e2e-api.db"), env.masterKey);
  await applyRelayPair({
    db,
    masterKey: env.masterKey,
    relayPairId: pairId,
    sshExec: buildSshExecUsingSpawn(),
    subscriberApply: { mutation },
  });
  db.close();
  await dockerExec("/docker/e2e-relay-activate.sh exit");
  await restartHy2ForPair(pairId);
}

async function restartHy2ForPair(pairId: number): Promise<void> {
  await syncIsolatedHy2ToLegacyE2e(pairId);
  await dockerExec("pkill -f 'hysteria server' || true");
  const unit = "test-hy2.service";
  const r = await dockerExec(`/docker/e2e-restart-sidecar-unit.sh ${unit}`);
  if (r.code !== 0) throw new Error(`hy2 restart failed: ${r.stderr || r.stdout}`);
}

async function hy2ProofViaEntry(token: string, obfs: string): Promise<boolean> {
  for (let attempt = 0; attempt < 45; attempt++) {
    if (await hy2ProofOnce(token, obfs, "172.30.0.10:25443")) return true;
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

  await dockerExec("/docker/e2e-relay-activate.sh exit");
  await restartHy2ForPair(state.pairId);
  for (let i = 0; i < 60; i++) {
    const port = await dockerExec("bash -lc 'ss -ulnp | grep -qE \":25443\\\\s\"'");
    if (port.code === 0) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  for (let i = 0; i < 30; i++) {
    const m = await dockerExec("curl -fsS --max-time 2 http://127.0.0.1:18881/ | head -c 20");
    if (m.code === 0 && m.stdout.includes("EXIT")) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  const obfs = await hy2Obfs(state.pairId);
  if (!obfs) throw new Error("missing hy2 obfs on exit");

  const originalOk = await hy2ProofViaEntry(state.token, obfs);
  if (!originalOk) throw new Error("original subscriber hy2 proof failed before lifecycle");

  const addToken = "33333333-3333-4333-8333-333333333333";
  const add = await api(`/relay-pairs/${state.pairId}/subscribers`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ displayName: "Lifecycle-Add", token: addToken }),
  });
  if (!add.res.ok) throw new Error(`add subscriber: ${add.text}`);
  const addedId = (add.json as { id: number }).id;
  await applySubscriberMutationAndRestartHy2(state.pairId, { kind: "add", subId: addedId });
  const tokenPresent = await dockerExec(
    `grep -qF '${addToken}' /opt/vpn-manager/test-hy2/config.yaml || grep -qF '${addToken}' /opt/vpn-manager/sidecars/${pairNamespace(state.pairId)}/hy2/config.yaml`,
  );
  if (tokenPresent.code !== 0) {
    throw new Error("added subscriber token missing from exit hy2 config after apply");
  }
  if (!(await hy2ProofViaEntry(addToken, obfs))) {
    const diag = await dockerExec("tail -40 /tmp/hy2-client.log 2>/dev/null; tail -30 /tmp/hy2.log 2>/dev/null");
    throw new Error(`hy2 proof failed for added subscriber: ${diag.stdout || diag.stderr}`);
  }
  if (!(await hy2ProofViaEntry(state.token, obfs))) throw new Error("original subscriber lost access after add");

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

  await applySubscriberMutationAndRestartHy2(state.pairId, {
    kind: "rotate",
    subId: added.id,
    previousToken: addToken,
  });
  if (await hy2ProofViaEntry(addToken, obfs)) throw new Error("old token still works after rotate");
  if (!(await hy2ProofViaEntry(newToken, obfs))) throw new Error("rotated token hy2 proof failed");
  if (!(await hy2ProofViaEntry(state.token, obfs))) throw new Error("original subscriber lost access after rotate");

  const del = await api(`/relay-pairs/${state.pairId}/subscribers/${added.id}`, { method: "DELETE" });
  if (!del.res.ok) throw new Error(`delete: ${del.text}`);

  await applySubscriberMutationAndRestartHy2(state.pairId, {
    kind: "remove",
    subId: added.id,
    token: newToken,
    displayName: "Lifecycle-Add",
  });
  if (await hy2ProofViaEntry(newToken, obfs)) throw new Error("deleted subscriber token still works");
  if (!(await hy2ProofViaEntry(state.token, obfs))) throw new Error("original subscriber lost access after delete");

  console.log("subscriber-lifecycle-check OK");
}

if (import.meta.main) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}