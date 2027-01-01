#!/usr/bin/env bun
/**
 * After api-harness: add/rotate/delete a subscriber on an applied pair via guarded apply only.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { applyRelayPair } from "../../apps/server/src/relay/relayApply";
import { decryptRelaySecrets } from "../../apps/server/src/relay/relaySecretsCrypto";
import { refreshRelaySubscriberArtifactsInDb } from "../../apps/server/src/relay/relaySubscriberSync";
import { relayPairConfigSchema } from "../../apps/server/src/relay/types";
import { loadEnv } from "../../apps/server/src/env";
import { buildSshExecUsingSpawn } from "../../apps/server/src/vpn/sshExec";
import { openE2eDatabase } from "./e2eDb";
import {
  ENTRY_CONTAINER,
  EXIT_CONTAINER,
  hy2ProofViaEntryWithTarget,
  resolveEntryHy2E2eTarget,
  waitForEntryHy2Udp,
} from "./entryHy2E2e";

const ROOT = join(import.meta.dir, "../..");
const statePath = join(ROOT, "scripts/relay-e2e/fixtures/e2e-harness-state.json");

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

async function refreshHarnessSubscriberOnExit(pairId: number, subId: number) {
  loadServerDotenv();
  process.env.VPN_SSH_ENABLED = "1";
  process.env.DATABASE_PATH = join(ROOT, "scripts/relay-e2e/.tmp/e2e-api.db");
  const env = loadEnv();
  const db = openE2eDatabase(process.env.DATABASE_PATH, env.masterKey);
  const row = db
    .query<{ config_json: string; secrets_ciphertext: Uint8Array; secrets_nonce: Uint8Array }, [number]>(
      "SELECT config_json, secrets_ciphertext, secrets_nonce FROM relay_pairs WHERE id = ?",
    )
    .get(pairId);
  if (!row) throw new Error(`relay pair ${pairId} missing in harness db`);
  const config = relayPairConfigSchema.parse(JSON.parse(row.config_json));
  const secrets = await decryptRelaySecrets(env.masterKey, row.secrets_ciphertext, row.secrets_nonce);
  refreshRelaySubscriberArtifactsInDb({ db, relayPairId: pairId, subId, config, secrets });
  await applyRelayPair({
    db,
    masterKey: env.masterKey,
    relayPairId: pairId,
    sshExec: buildSshExecUsingSpawn(),
  });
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

function dockerExec(script: string) {
  return dockerExecOn(EXIT_CONTAINER, script);
}

async function main() {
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

  const hy2Target = await resolveEntryHy2E2eTarget();
  const skipHy2Proof =
    process.env.RELAY_E2E_LOCAL_XRAY === "1" ||
    (!hy2Target.earlyTerminate && hy2Target.udpPort !== "25443");
  if (skipHy2Proof) {
    const reason =
      process.env.RELAY_E2E_LOCAL_XRAY === "1"
        ? "RELAY_E2E_LOCAL_XRAY=1; hy2 covered by e2e-proof / early-terminate-check"
        : `tiered entry :${hy2Target.udpPort}; see early-terminate-check`;
    console.log(`subscriber-lifecycle-check: skip hy2 client proofs (${reason})`);
  } else {
    await dockerExecOn(ENTRY_CONTAINER, "/docker/e2e-relay-activate.sh entry");
    await dockerExec("/docker/e2e-relay-activate.sh exit");
    await waitForEntryHy2Udp(hy2Target, 120_000);
  }
  for (let i = 0; i < 30; i++) {
    const m = await dockerExec("curl -fsS --max-time 2 http://127.0.0.1:18881/ | head -c 20");
    if (m.code === 0 && m.stdout.includes("EXIT")) break;
    await new Promise((r) => setTimeout(r, 1000));
  }

  const hy2ProofViaEntry = (token: string) => hy2ProofViaEntryWithTarget(hy2Target, token);

  if (!skipHy2Proof) {
    const originalOk = await hy2ProofViaEntry(state.token);
    if (!originalOk) {
      const log = await dockerExec("tail -40 /tmp/hy2-client.log 2>/dev/null || true");
      throw new Error(
        `original subscriber hy2 proof failed before lifecycle (server=${hy2Target.server} early=${hy2Target.earlyTerminate})\n${log.stdout}`,
      );
    }
  }

  const addToken = "33333333-3333-4333-8333-333333333333";
  const add = await api(`/relay-pairs/${state.pairId}/subscribers`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ displayName: "Lifecycle-Add", token: addToken }),
  });
  if (!add.res.ok) throw new Error(`add subscriber: ${add.text}`);

  if (!skipHy2Proof) {
    if (!(await hy2ProofViaEntry(addToken))) throw new Error("hy2 proof failed for added subscriber");
    if (!(await hy2ProofViaEntry(state.token))) throw new Error("original subscriber lost access after add");
  }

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

  if (!skipHy2Proof) {
    if (await hy2ProofViaEntry(addToken)) throw new Error("old token still works after rotate");
    if (!(await hy2ProofViaEntry(newToken))) throw new Error("rotated token hy2 proof failed");
    if (!(await hy2ProofViaEntry(state.token))) throw new Error("original subscriber lost access after rotate");
  }

  const del = await api(`/relay-pairs/${state.pairId}/subscribers/${added.id}`, { method: "DELETE" });
  if (!del.res.ok) throw new Error(`delete: ${del.text}`);

  if (!skipHy2Proof) {
    if (await hy2ProofViaEntry(newToken)) throw new Error("deleted subscriber token still works");
    if (!(await hy2ProofViaEntry(state.token))) throw new Error("original subscriber lost access after delete");
  }

  await refreshHarnessSubscriberOnExit(state.pairId, state.subId);
  if (!skipHy2Proof) {
    await dockerExecOn(ENTRY_CONTAINER, "/docker/e2e-relay-activate.sh entry");
    await dockerExec("/docker/e2e-relay-activate.sh exit");
  }

  console.log(
    skipHy2Proof ? "subscriber-lifecycle-check OK (api-only hy2 deferred)" : "subscriber-lifecycle-check OK",
  );
}

if (import.meta.main) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}