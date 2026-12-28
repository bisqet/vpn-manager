import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync, chmodSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Database } from "bun:sqlite";
import { withDefaultRelayConfig } from "./defaults";
import { allocatePortsForPair, getPurposeSpec } from "./portAllocator";
import { buildRelayRenderContext } from "./relayRenderContext";
import {
  renderIsolatedEntryFirewallScript,
  renderUfwSyncTaggedAllowsShell,
} from "./isolatedRelayFirewall";
import { backboneLayout } from "./relayBackboneLayout";
import { buildChainTeardownScript, pairTeardownScope } from "./relayTeardown";
import { prepareProtectedDb } from "../testHelpers/protectedSeed";
import { migrate } from "../db/migrate";

function gitRepoRoot(): string {
  const r = spawnSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" });
  expect(r.status).toBe(0);
  return r.stdout.trim();
}

function runWithStubs(script: string, stubDir: string, env: Record<string, string> = {}): {
  status: number | null;
  stdout: string;
  stderr: string;
} {
  return spawnSync("bash", ["-c", script], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${stubDir}:${process.env.PATH ?? ""}`, ...env },
  });
}

function writeStub(stubDir: string, name: string, body: string): void {
  const p = join(stubDir, name);
  writeFileSync(p, body);
  chmodSync(p, 0o755);
}

function setupFwStubs(stubDir: string): {
  iptablesLog: string;
  ufwLog: string;
  ufwStatus: string;
} {
  const iptablesLog = join(stubDir, "iptables.log");
  const ufwLog = join(stubDir, "ufw.log");
  const ufwStatus = join(stubDir, "ufw.status");
  writeFileSync(ufwStatus, `Status: active\n`);
  const savePath = join(stubDir, "iptables-save");
  writeStub(
    stubDir,
    "iptables",
    `#!/bin/bash
echo "$*" >> "${iptablesLog}"
case "$1" in
  -S) if [ "$2" = "INPUT" ]; then cat "${savePath}" 2>/dev/null || true; fi ;;
  -C) exit 1 ;;
  -D)
    shift
    pat=$(printf '%s' "$*" | sed 's/^-D/-A/')
    if [ -f "${savePath}" ]; then
      grep -Fv "$pat" "${savePath}" > "${savePath}.tmp" 2>/dev/null || true
      mv "${savePath}.tmp" "${savePath}" 2>/dev/null || true
    fi
    exit 0
    ;;
  *) exit 0 ;;
esac
exit 0
`,
  );
  writeStub(
    stubDir,
    "ip6tables",
    `#!/bin/bash
echo "$*" >> "${iptablesLog}"
case "$1" in -C) exit 1 ;; *) exit 0 ;; esac
`,
  );
  writeStub(stubDir, "nft", `#!/bin/bash
exit 1
`);
  writeStub(
    stubDir,
    "ufw",
    `#!/bin/bash
echo "$*" >> "${ufwLog}"
if [ "$1" = "status" ]; then
  cat "${ufwStatus}"
  exit 0
fi
if [ "$1" = "--force" ] && [ "$2" = "delete" ]; then
  n="$3"
  awk -v n="$n" '$0 !~ "\\[ *" n "]" { print }' "${ufwStatus}" > "${ufwStatus}.tmp" 2>/dev/null || true
  mv "${ufwStatus}.tmp" "${ufwStatus}" 2>/dev/null || true
  exit 0
fi
if [ "$1" = "allow" ]; then
  exit 0
fi
exit 0
`);
  return { iptablesLog, ufwLog, ufwStatus };
}

function seedIsolated(db: Database, pairId: number, shareBackbone: boolean) {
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
  });
  const config = withDefaultRelayConfig({
    name: `p${pairId}`,
    shareBackbone,
    entryAddresses: { ipv4: "203.0.113.1" },
    exitAddresses: { ipv4: "203.0.113.2", tlsName: "exit.example" },
    allocatedPorts: allocated,
    backboneTls: { domain: "exit.example", available: false, checkedAt: new Date().toISOString() },
  });
  db.query(`UPDATE relay_pairs SET config_json = ? WHERE id = ?`).run(JSON.stringify(config), pairId);
  const ctx = buildRelayRenderContext({ pairId, entryProfileId: entry, exitProfileId: exit, config });
  return { config, ctx, entry, exit };
}

describe("isolated firewall and teardown stub execution", () => {
  test("entry guard uses tier5ReversePort and removes stale INPUT jump", () => {
    const db = new Database(":memory:");
    const { config, ctx } = seedIsolated(db, 7, true);
    const layout = backboneLayout(ctx);
    const stubDir = mkdtempSync(join(tmpdir(), "fw-stub-"));
    const { iptablesLog } = setupFwStubs(stubDir);
    writeFileSync(join(stubDir, "iptables-save"), `-A INPUT -p tcp --dport 9999 -j VPNMGR_P7_IN\n`);
    const script = renderIsolatedEntryFirewallScript({ config, ctx });
    const r = runWithStubs(script, stubDir);
    expect(r.status).toBe(0);
    const log = readFileSync(iptablesLog, "utf8");
    expect(log).toContain(`--dport ${layout.tier5ReversePort}`);
    expect(log).not.toContain("24680");
    expect(log).toMatch(/-D INPUT|INPUT jump/);
  });

  test("UFW sync removes stale tagged rules and keeps untagged ports (stubbed ufw)", () => {
    const stubDir = mkdtempSync(join(tmpdir(), "ufw-stub-"));
    const ufwStatusPath = join(stubDir, "ufw.status");
    const tag = "vpn-manager-p8-entry";
    writeFileSync(
      ufwStatusPath,
      `Status: active\n     [ 1] 4000/tcp                     ALLOW IN    Anywhere\n     [ 2] 4001/tcp                     ALLOW IN    Anywhere # ${tag}\n`,
    );
    writeStub(
      stubDir,
      "ufw",
      `#!/bin/bash
if [ "$1" = status ]; then cat "${ufwStatusPath}"; exit 0; fi
if [ "$1" = --force ] && [ "$2" = delete ]; then
  sed -i "/^     \\\\[ *$3\\\\]/d" "${ufwStatusPath}" 2>/dev/null || true
  exit 0
fi
if [ "$1" = allow ]; then exit 0; fi
exit 0
`,
    );
    const sync = renderUfwSyncTaggedAllowsShell(tag, [{ port: 4000, proto: "tcp" }]);
    const syncPath = join(stubDir, "run-sync.sh");
    writeFileSync(syncPath, sync);
    chmodSync(syncPath, 0o755);
    const r = spawnSync("bash", [syncPath], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${stubDir}:/usr/bin:/bin` },
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("UFW_SYNC:removed tcp/4001");
    expect(r.stdout).toContain("UFW_SYNC:allow tcp/4000");
    const after = readFileSync(ufwStatusPath, "utf8");
    expect(after).toContain("4000/tcp");
    expect(after).not.toContain("4001/tcp");
  });

  test("teardown order, TEARDOWN_DONE, and nginx failure exits nonzero after firewall", () => {
    const db = new Database(":memory:");
    const { config, entry, exit } = seedIsolated(db, 11, true);
    const scope = pairTeardownScope(db, 11, entry, exit, config);
    const teardown = buildChainTeardownScript(config, "entry", 22, scope);
    const nginxIdx = teardown.indexOf("teardown_nginx_failed=0");
    const pathsIdx = teardown.indexOf("shopt -s nullglob");
    const fwIdx = teardown.indexOf("CLOSED_FW:iptables");
    expect(nginxIdx).toBeGreaterThan(0);
    expect(pathsIdx).toBeGreaterThan(nginxIdx);
    expect(fwIdx).toBeGreaterThan(pathsIdx);
    const failGate = teardown.indexOf("teardown_nginx_failed:-0}");
    const doneIdx = teardown.lastIndexOf("echo 'TEARDOWN_DONE'");
    expect(failGate).toBeGreaterThan(0);
    expect(failGate).toBeLessThan(doneIdx);

    const gate = runWithStubs(
      `set +e
teardown_nginx_failed=1
echo stub-iptables >/dev/null
if [ "\${teardown_nginx_failed:-0}" -ne 0 ]; then exit 1; fi
echo TEARDOWN_DONE`,
      mkdtempSync(join(tmpdir(), "gate-")),
    );
    expect(gate.status).toBe(1);
    expect(gate.stdout).not.toContain("TEARDOWN_DONE");
  });

  test("includeSharedBackbone false skips backbone UFW tag on exit teardown", () => {
    const db = new Database(":memory:");
    const { config, ctx, entry, exit } = seedIsolated(db, 12, false);
    const scope = pairTeardownScope(db, 12, entry, exit, config);
    scope.includeSharedBackbone = false;
    const script = buildChainTeardownScript(config, "exit", 22, scope);
    const bbTag = `vpn-manager-${ctx.bbNs}-exit`;
    const pairTag = ctx.exit.ufwCommentTag;
    if (bbTag !== pairTag) {
      expect(script).not.toContain(`tag='${bbTag}'`);
    }
    expect(script).toContain(`tag='${pairTag}'`);
  });

  test(
    "legacy buildChainTeardownScript is byte-identical to origin/master",
    () => {
    const config = withDefaultRelayConfig({
      name: "legacy-parity",
      entryAddresses: { ipv4: "198.51.100.10" },
      exitAddresses: { ipv4: "198.51.100.20", tlsName: "exit.example" },
      cdnFallback: {
        enabled: true,
        serviceName: "xray-cdn-test",
        nginxConfName: "vpn-manager-cdn-test.conf",
      },
    });
    const repo = gitRepoRoot();
    const masterRef = (() => {
      for (const ref of ["origin/master", "master"]) {
        const r = spawnSync("git", ["rev-parse", "--verify", ref], { cwd: repo, encoding: "utf8" });
        if (r.status === 0) return ref;
      }
      throw new Error("master ref not available for legacy teardown parity");
    })();
    spawnSync("git", ["worktree", "prune"], { cwd: repo });
    const wt = mkdtempSync(join(tmpdir(), "vpn-mgr-master-wt-"));
    const wtAdd = spawnSync(
      "git",
      ["worktree", "add", "--detach", wt, masterRef],
      { cwd: repo, encoding: "utf8", timeout: 90_000 },
    );
    expect(wtAdd.status).toBe(0);
    const runner = `
import { buildChainTeardownScript } from "./apps/server/src/relay/relayTeardown.ts";
import { withDefaultRelayConfig } from "./apps/server/src/relay/defaults.ts";
const config = withDefaultRelayConfig(JSON.parse(process.env.PARITY_CONFIG!));
const side = process.env.PARITY_SIDE as "entry" | "exit";
const ssh = Number(process.env.PARITY_SSH!);
process.stdout.write(buildChainTeardownScript(config, side, ssh));
`;
    for (const side of ["entry", "exit"] as const) {
      const ours = buildChainTeardownScript(config, side, 2222);
      const master = spawnSync("bun", ["-e", runner], {
        cwd: wt,
        encoding: "utf8",
        timeout: 90_000,
        env: {
          ...process.env,
          PARITY_CONFIG: JSON.stringify(config),
          PARITY_SIDE: side,
          PARITY_SSH: "2222",
        },
      });
      expect(master.status).toBe(0);
      expect(ours).toBe(master.stdout);
    }
    spawnSync("git", ["worktree", "remove", "--force", wt], { cwd: repo, timeout: 60_000 });
    },
    120_000,
  );
});