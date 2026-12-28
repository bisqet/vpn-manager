import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  writeFileSync,
  chmodSync,
  readFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Database } from "bun:sqlite";
import { withDefaultRelayConfig } from "./defaults";
import { allocatePortsForPair, getPurposeSpec } from "./portAllocator";
import { buildRelayRenderContext } from "./relayRenderContext";
import {
  renderIsolatedEntryFirewallScript,
  renderShellUfwUntaggedAllowPresentFunction,
  renderUfwSyncTaggedAllowsShell,
} from "./isolatedRelayFirewall";
import { backboneLayout } from "./relayBackboneLayout";
import { buildChainTeardownScript, pairTeardownScope } from "./relayTeardown";
import { prepareProtectedDb } from "../testHelpers/protectedSeed";
import { migrate } from "../db/migrate";

const LEGACY_CHAIN_TEARDOWN_FIXTURE_DIR = join(
  import.meta.dir,
  "fixtures",
  "legacyChainTeardown",
);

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
      `Status: active\n4000/tcp                     ALLOW       Anywhere\n     [ 2] 4001/tcp                     ALLOW IN    Anywhere # ${tag}\n`,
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
    expect(r.stdout).not.toContain("UFW_SYNC:allow");
    const after = readFileSync(ufwStatusPath, "utf8");
    expect(after).toContain("4000/tcp");
    expect(after).not.toContain("4001/tcp");
  });

  test("ufw untagged allow detection ignores false positives and honors plain ALLOW Anywhere", () => {
    const stubDir = mkdtempSync(join(tmpdir(), "ufw-allow-check-"));
    const ufwPath = join(stubDir, "ufw");
    const statusPath = join(stubDir, "ufw-status.txt");
    const tag = "vpn-mgr-ufw-test";
    writeFileSync(
      statusPath,
      `Status: active
22/tcp                     DENY        Anywhere
80/tcp                     ALLOW OUT   Anywhere
443/tcp                    ALLOW FWD   Anywhere
8080/tcp                   ALLOW       203.0.113.0
9090/tcp                   ALLOW       Anywhere # note 80/tcp bogus
8080/tcp (v6)              ALLOW       Anywhere
7777/tcp                   ALLOW       Anywhere
`,
    );
    writeFileSync(
      ufwPath,
      `#!/usr/bin/env bash
if [ "$1" = status ] && [ "\${2:-}" != "numbered" ]; then cat "${statusPath}"; exit 0; fi
if [ "$1" = status ]; then cat "${statusPath}"; exit 0; fi
if [ "$1" = allow ]; then echo "UFW_SYNC:allow $*" >> "${stubDir}/allows.log"; exit 0; fi
exit 0
`,
    );
    chmodSync(ufwPath, 0o755);
    const probe = `#!/usr/bin/env bash
set -euo pipefail
${renderShellUfwUntaggedAllowPresentFunction()}
check() { ufw_untagged_allow_present "$1" "$2"; }
check 80 tcp && echo BAD80 || true
check 22 tcp && echo BAD22 || true
check 8080 tcp && echo BAD8080 || true
check 7777 tcp && echo OK7777
`;
    const probePath = join(stubDir, "probe.sh");
    writeFileSync(probePath, probe);
    chmodSync(probePath, 0o755);
    const pr = spawnSync("bash", [probePath], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${stubDir}:/usr/bin:/bin` },
    });
    expect(pr.stdout).toContain("OK7777");
    expect(pr.stdout).not.toContain("BAD80");
    expect(pr.stdout).not.toContain("BAD22");
    expect(pr.stdout).not.toContain("BAD8080");

    writeFileSync(statusPath, `Status: active\n8888/tcp                     ALLOW       Anywhere\n`);
    const sync = renderUfwSyncTaggedAllowsShell(tag, [{ port: 8888, proto: "tcp" }]);
    const syncPath = join(stubDir, "sync.sh");
    writeFileSync(syncPath, sync);
    chmodSync(syncPath, 0o755);
    const sr = spawnSync("bash", [syncPath], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${stubDir}:/usr/bin:/bin` },
    });
    expect(sr.status).toBe(0);
    expect(sr.stdout).not.toContain("UFW_SYNC:allow");
    expect(existsSync(join(stubDir, "allows.log"))).toBe(false);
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

  test("legacy buildChainTeardownScript matches master fixture", () => {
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
    for (const side of ["entry", "exit"] as const) {
      const ours = buildChainTeardownScript(config, side, 2222);
      const fixture = readFileSync(
        join(LEGACY_CHAIN_TEARDOWN_FIXTURE_DIR, `legacy-chain-teardown-${side}.sh`),
        "utf8",
      );
      expect(ours).toBe(fixture);
    }
  });
});