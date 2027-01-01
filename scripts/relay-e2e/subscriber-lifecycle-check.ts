#!/usr/bin/env bun
/**
 * After api-harness: add/rotate/delete a subscriber on an applied pair via guarded apply only.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  ENTRY_CONTAINER,
  EXIT_CONTAINER,
  hy2ProofViaEntryWithTarget,
  prepareEarlyTerminateUseChainHy2,
  resolveEntryHy2E2eTarget,
  waitForEntryHy2Udp,
} from "./entryHy2E2e";
import { reapplyHarnessEarlyTerminate } from "./reapplyHarnessEarlyTerminate";

const ROOT = join(import.meta.dir, "../..");
const statePath = join(ROOT, "scripts/relay-e2e/fixtures/e2e-harness-state.json");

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

  await reapplyHarnessEarlyTerminate({
    pairId: state.pairId,
    apiBase: base,
    cookie,
  });

  const hy2Target = await resolveEntryHy2E2eTarget();
  await dockerExecOn(ENTRY_CONTAINER, "/docker/e2e-relay-activate.sh entry");
  await dockerExec("/docker/e2e-relay-activate.sh exit");
  await waitForEntryHy2Udp(hy2Target);
  if (hy2Target.earlyTerminate) {
    await prepareEarlyTerminateUseChainHy2();
  }
  for (let i = 0; i < 30; i++) {
    const m = await dockerExec("curl -fsS --max-time 2 http://127.0.0.1:18881/ | head -c 20");
    if (m.code === 0 && m.stdout.includes("EXIT")) break;
    await new Promise((r) => setTimeout(r, 1000));
  }

  const hy2ProofViaEntry = (token: string) => hy2ProofViaEntryWithTarget(hy2Target, token);

  const originalOk = await hy2ProofViaEntry(state.token);
  if (!originalOk) {
    const log = await dockerExec("tail -40 /tmp/hy2-client.log 2>/dev/null || true");
    throw new Error(
      `original subscriber hy2 proof failed before lifecycle (server=${hy2Target.server} early=${hy2Target.earlyTerminate})\n${log.stdout}`,
    );
  }

  const addToken = "33333333-3333-4333-8333-333333333333";
  const add = await api(`/relay-pairs/${state.pairId}/subscribers`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ displayName: "Lifecycle-Add", token: addToken }),
  });
  if (!add.res.ok) throw new Error(`add subscriber: ${add.text}`);

  if (!(await hy2ProofViaEntry(addToken))) throw new Error("hy2 proof failed for added subscriber");
  if (!(await hy2ProofViaEntry(state.token))) throw new Error("original subscriber lost access after add");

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

  if (await hy2ProofViaEntry(addToken)) throw new Error("old token still works after rotate");
  if (!(await hy2ProofViaEntry(newToken))) throw new Error("rotated token hy2 proof failed");
  if (!(await hy2ProofViaEntry(state.token))) throw new Error("original subscriber lost access after rotate");

  const del = await api(`/relay-pairs/${state.pairId}/subscribers/${added.id}`, { method: "DELETE" });
  if (!del.res.ok) throw new Error(`delete: ${del.text}`);

  if (await hy2ProofViaEntry(newToken)) throw new Error("deleted subscriber token still works");
  if (!(await hy2ProofViaEntry(state.token))) throw new Error("original subscriber lost access after delete");

  console.log("subscriber-lifecycle-check OK");
}

if (import.meta.main) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}