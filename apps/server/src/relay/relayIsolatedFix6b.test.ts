import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync, chmodSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Database } from "bun:sqlite";
import { migrate } from "../db/migrate";
import { prepareProtectedDb } from "../testHelpers/protectedSeed";
import { withDefaultRelayConfig } from "./defaults";
import { allocatePortsForPair } from "./portAllocator";
import { buildRelayRenderContext, pairFwScriptPath } from "./relayRenderContext";
import {
  backboneUfwCommentTag,
  collectExitPublicBackbonePorts,
  renderIsolatedExitFirewallScript,
  renderIsolatedEntryFirewallScript,
  renderUfwSyncTaggedAllowsShell,
} from "./isolatedRelayFirewall";
import { renderTransactionalNginxSnippetRemoveScript } from "./relayNginxTransactional";
import { buildRelayRollbackScript } from "./relayRollback";
import { buildChainTeardownScript, pairTeardownScope } from "./relayTeardown";
import { generateRelayPairSecrets } from "./keys";

function bashRun(script: string, stubDir: string, env: Record<string, string> = {}): {
  status: number | null;
  stdout: string;
  stderr: string;
} {
  const path = join(stubDir, "run.sh");
  writeFileSync(path, script);
  chmodSync(path, 0o755);
  return spawnSync("bash", [path], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${stubDir}:/usr/bin:/bin`, ...env },
  });
}

function writeRenumberingUfwStub(stubDir: string, statusFile: string): void {
  writeFileSync(
    join(stubDir, "ufw"),
    `#!/usr/bin/env bash
set -euo pipefail
STATUS='${statusFile}'
renumber_rules() {
  {
    echo "Status: active"
    awk '/^[[:space:]]*\\[/ {
      sub(/^[^[]*\\[[[:space:]]*[0-9]+[[:space:]]*\\]/, "")
      printf "     [ %d]%s\\n", ++i, $0
    }' "$STATUS"
  } > "$STATUS.tmp"
  mv "$STATUS.tmp" "$STATUS"
}
if [ "$1" = "status" ]; then
  cat "$STATUS"
  exit 0
fi
if [ "$1" = "--force" ] && [ "$2" = "delete" ]; then
  n="$3"
  awk -v n="$n" '
    /^[[:space:]]*\\[/ {
      line = $0
      sub(/^[[:space:]]*\\[[[:space:]]*/, "", line)
      num = line
      sub(/\\].*/, "", num)
      if (num + 0 == n + 0) next
    }
    { print }
  ' "$STATUS" > "$STATUS.tmp"
  mv "$STATUS.tmp" "$STATUS"
  renumber_rules
  exit 0
fi
if [ "$1" = "allow" ]; then
  shift
  tag=""
  prev=""
  for arg in "$@"; do
    if [ "$prev" = "comment" ]; then tag="$arg"; fi
    prev="$arg"
  done
  proto_port="$1"
  echo "     [ 99] $proto_port ALLOW IN Anywhere             # $tag" >> "$STATUS"
  renumber_rules
  exit 0
fi
exit 0
`,
  );
  chmodSync(join(stubDir, "ufw"), 0o755);
}

function seedIsolated(db: Database, pairId: number, shareBackbone = true) {
  migrate(db);
  prepareProtectedDb(db);
  const ins = db.query<{ id: number }, [string, string]>(
    `INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce, panel_hostname)
     VALUES (?, ?, 22, 'root', x'00', x'00', ?) RETURNING id`,
  );
  const entry = ins.get("e", "10.0.0.1", "10.0.0.1")!.id;
  const exit = ins.get("x", "10.0.0.2", "10.0.0.2")!.id;
  db.query(
    `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json, secrets_ciphertext, secrets_nonce)
     VALUES (?, ?, ?, ?, '{}', x'00', x'00')`,
  ).run(pairId, `p${pairId}`, entry, exit);
  const allocated = allocatePortsForPair(db, {
    pairId,
    entryProfileId: entry,
    exitProfileId: exit,
    shareBackbone,
    effectiveBackboneMode: "censored",
    yahooEnabled: true,
    yahooSlitokEnabled: true,
  });
  const config = withDefaultRelayConfig({
    name: `p${pairId}`,
    shareBackbone,
    backboneNetworkMode: "censored",
    entryAddresses: { ipv4: "203.0.113.1" },
    exitAddresses: { ipv4: "203.0.113.2", tlsName: "exit.example" },
    allocatedPorts: allocated,
    backboneTls: { domain: "exit.example", available: true, checkedAt: new Date().toISOString() },
    ratholeServices: [
      { name: "yahoo", protocol: "tcp", entryBindPort: 38_000, exitLocalPort: 38_000 },
      { name: "yahoo_slitok", protocol: "tcp", entryBindPort: 42_801, exitLocalPort: 42_801 },
    ],
  });
  db.query(`UPDATE relay_pairs SET config_json = ? WHERE id = ?`).run(JSON.stringify(config), pairId);
  const ctx = buildRelayRenderContext({ pairId, entryProfileId: entry, exitProfileId: exit, config });
  return { config, ctx, entry, exit };
}

describe("isolated relay fix-6b firewall and teardown", () => {
  test("UFW sync removes two stale tagged rules after renumbering and keeps untagged port", () => {
    const stubDir = mkdtempSync(join(tmpdir(), "ufw6b-"));
    const statusFile = join(stubDir, "ufw.status");
    const tag = "vpn-manager-bb-sync-test";
    writeFileSync(
      statusFile,
      `Status: active
     [ 1] 5000/tcp                     ALLOW IN    Anywhere
     [ 2] 5001/tcp                     ALLOW IN    Anywhere # ${tag}
     [ 3] 5002/udp                     ALLOW IN    Anywhere # ${tag}
`,
    );
    writeRenumberingUfwStub(stubDir, statusFile);
    const sync = renderUfwSyncTaggedAllowsShell(tag, []);
    const r = bashRun(sync, stubDir);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("UFW_SYNC:removed tcp/5001");
    expect(r.stdout).toContain("UFW_SYNC:removed udp/5002");
    const after = readFileSync(statusFile, "utf8");
    expect(after).toContain("5000/tcp");
    expect(after).not.toContain("5001/tcp");
    expect(after).not.toContain("5002/udp");
    expect(after).not.toMatch(/# vpn-manager-bb-sync-test$/m);
  });

  test("UFW sync skips allow when port already open via untagged rule", () => {
    const stubDir = mkdtempSync(join(tmpdir(), "ufw6b-skip-"));
    const statusFile = join(stubDir, "ufw.status");
    const tag = "vpn-manager-p-skip";
    writeFileSync(statusFile, `Status: active\n6000/tcp                     ALLOW       Anywhere\n`);
    writeRenumberingUfwStub(stubDir, statusFile);
    const sync = renderUfwSyncTaggedAllowsShell(tag, [{ port: 6000, proto: "tcp" }]);
    const r = bashRun(sync, stubDir);
    expect(r.status).toBe(0);
    expect(r.stdout).not.toContain("UFW_SYNC:allow");
    expect(readFileSync(statusFile, "utf8")).not.toContain(tag);
  });

  test("exit firewall uses effectiveBackboneMode free vs auto ports", async () => {
    const db = new Database(":memory:");
    const { config, ctx } = seedIsolated(db, 20);
    const freePorts = collectExitPublicBackbonePorts(ctx, config, "free");
    const autoPorts = collectExitPublicBackbonePorts(ctx, config, "auto");
    expect(freePorts.length).toBeGreaterThan(0);
    expect(autoPorts.length).toBeGreaterThan(freePorts.length);
    const freeScript = renderIsolatedExitFirewallScript({ config, ctx, effectiveBackboneMode: "free" });
    const freeSs = freePorts.find((p) => p.proto === "udp" && freePorts.some((x) => x.port === p.port && x.proto === "tcp"));
    if (freeSs) {
      expect(freeScript).toContain(`${freeSs.port}/udp`);
      expect(freeScript).toContain(`${freeSs.port}/tcp`);
    }
    const autoScript = renderIsolatedExitFirewallScript({ config, ctx, effectiveBackboneMode: "auto" });
    expect(autoScript.length).toBeGreaterThan(freeScript.length);
  });

  test("entry backbone UFW sync runs with empty tier5 list to drop stale tier5 rule", () => {
    const db = new Database(":memory:");
    const { config, ctx } = seedIsolated(db, 21);
    const bbTag = backboneUfwCommentTag(ctx.bbNs, "entry");
    const stubDir = mkdtempSync(join(tmpdir(), "entry-bb-ufw-"));
    const statusFile = join(stubDir, "ufw.status");
    writeFileSync(
      statusFile,
      `Status: active
     [ 1] 24000/tcp ALLOW IN Anywhere # ${bbTag}
`,
    );
    writeRenumberingUfwStub(stubDir, statusFile);
    writeFileSync(join(stubDir, "iptables"), `#!/bin/bash\nexit 0\n`);
    writeFileSync(join(stubDir, "ip6tables"), `#!/bin/bash\nexit 0\n`);
    chmodSync(join(stubDir, "iptables"), 0o755);
    chmodSync(join(stubDir, "ip6tables"), 0o755);
    const entryScript = renderIsolatedEntryFirewallScript({
      config: { ...config, backboneNetworkMode: "free" },
      ctx,
      effectiveBackboneMode: "free",
    });
    const r = bashRun(entryScript, stubDir);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(`UFW_SYNC:removed`);
    expect(readFileSync(statusFile, "utf8")).not.toContain(bbTag);
  });

  test("manual isolated rollback runs fw script when present else cleanup", async () => {
    const db = new Database(":memory:");
    const { config, ctx, entry, exit } = seedIsolated(db, 22);
    const secrets = await generateRelayPairSecrets();
    const entryRb = buildRelayRollbackScript("stamp-manual", "entry", config, secrets, {
      renderCtx: ctx,
    });
    const fw = pairFwScriptPath(ctx, "entry");
    expect(entryRb).toContain(`if [ -x '${fw.replace(/'/g, `'\\''`)}' ]`);
    expect(entryRb).toContain(`'${fw.replace(/'/g, `'\\''`)}'`);
    expect(entryRb).toContain("CLOSED_FW:");
    expect(entryRb).not.toMatch(/sshPort|ssh_port/);

    const exitRb = buildRelayRollbackScript("stamp-manual", "exit", config, secrets, {
      renderCtx: ctx,
    });
    expect(exitRb).toContain(pairFwScriptPath(ctx, "exit"));
    void entry;
    void exit;
  });

  test("transactional nginx remove succeeds when nginx is not installed", () => {
    const stubDir = mkdtempSync(join(tmpdir(), "ngx-rm-"));
    const root = join(stubDir, "root");
    mkdirSync(join(root, "etc/nginx/conf.d"), { recursive: true });
    const snippet = join(root, "etc/nginx/conf.d/test.conf");
    writeFileSync(snippet, "server {}\n");
    const localized = renderTransactionalNginxSnippetRemoveScript({ snippetPath: snippet });
    const r = bashRun(localized, stubDir);
    expect(r.status).toBe(0);
    expect(existsSync(snippet)).toBe(false);
  });

  test("exit teardown with includeSharedBackbone false skips backbone port cleanup actions", () => {
    const db = new Database(":memory:");
    const { config, ctx, entry, exit } = seedIsolated(db, 23, false);
    const scope = pairTeardownScope(db, 23, entry, exit, config);
    scope.includeSharedBackbone = false;
    const plan = buildChainTeardownScript(config, "exit", 22, scope);
    expect(plan).not.toMatch(/Flush isolated iptables chain VPNMGR_/);
    const bbPurposePort = config.allocatedPorts!.exit.bb_tier1_reality?.port;
    if (bbPurposePort) {
      expect(plan).not.toContain(`CLOSED_FW:.*${bbPurposePort}`);
    }
    const bbTag = backboneUfwCommentTag(ctx.bbNs, "exit");
    if (bbTag !== ctx.exit.ufwCommentTag) {
      expect(plan).not.toContain(`tag='${bbTag}'`);
    }
  });
});