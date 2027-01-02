import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { Database } from "bun:sqlite";
import { migrate } from "../db/migrate";
import { sha256Hex } from "../vpn/sshSftp";
import { withDefaultRelayConfig } from "./defaults";
import { allocatePortsForPair } from "./portAllocator";
import { generateRelayPairSecrets } from "./keys";
import { buildRelayRenderContext } from "./relayRenderContext";
import { exitSidecarConfigPath, exitSidecarDir } from "./relaySidecarAuth";
import {
  computeUnitRuntimeFingerprint,
  computeUnitRuntimeFingerprintFromDigests,
  exitRollbackRestartUnitsForChangedPaths,
  exitChangedTouchesManagedSidecar,
  exitSidecarSystemdUnit,
  legacyExitSidecarUnitForSlot,
  managedExitSidecarSlots,
  classifyUnitRuntimeStampAction,
  planExitSidecarUnitReloads,
  RELAY_PROTECTED_SYSTEMD_UNITS,
  runtimeInputPathsForExitSidecarUnit,
  runtimeInputPathsForLegacyExitSidecarUnit,
  runtimeInputPathsForRelayBackboneUnit,
  canBootstrapUnitRuntimeStamp,
  systemdUnitFromUnitFilePath,
  renderEnsureUnitFilesOnHostShell,
  renderRuntimeStampWriteShellForUnits,
  renderUnitRuntimeStampBootstrapProbeScript,
  parseUnitRuntimeStampBootstrapProbeStdout,
  unitRuntimeStampPath,
} from "./relayUnitRuntimeApply";
import { WATCHDOG_SCRIPT_PATH } from "./xrayTieredBackbone/constants";
import { backboneLayout } from "./relayBackboneLayout";
import {
  entryRestartUnitsForChangedPaths,
  exitRestartUnitsForChangedPaths,
} from "./relayApplyPaths";
import { buildRelayRollbackScript } from "./relayRollback";
import { buildAdoptExistingPairFixture } from "./adoptExistingPairFixture";

function isolatedCtx() {
  const db = new Database(":memory:");
  migrate(db);
  db.run(`INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce) VALUES ('e','203.0.113.1',22,'root',X'',X'')`);
  db.run(`INSERT INTO vpn_profiles (label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce) VALUES ('x','203.0.113.2',22,'root',X'',X'')`);
  const entryId = 1;
  const exitId = 2;
  db.run(`INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json) VALUES (1,'p',?,?, '{}')`, [
    entryId,
    exitId,
  ]);
  const allocated = allocatePortsForPair(db, {
    pairId: 1,
    entryProfileId: entryId,
    exitProfileId: exitId,
    shareBackbone: false,
    yahooEnabled: true,
    yahooSlitokEnabled: true,
  });
  const config = withDefaultRelayConfig({
    shareBackbone: false,
    allocatedPorts: allocated,
    entryAddresses: { ipv4: "203.0.113.1" },
    exitAddresses: { ipv4: "203.0.113.2", tlsName: "exit.example.test" },
  });
  const ctx = buildRelayRenderContext({
    pairId: 1,
    entryProfileId: entryId,
    exitProfileId: exitId,
    config,
  });
  db.close();
  return { ctx, config };
}

function digestMapForMaterial(paths: string[], material: Record<string, string>): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const p of paths) {
    out[p] = material[p] !== undefined ? sha256Hex(material[p]) : null;
  }
  return out;
}

function sandboxHostPath(sandboxRoot: string, hostPath: string): string {
  return join(sandboxRoot, hostPath.replace(/^\//, ""));
}

function writeHostPathFile(sandboxRoot: string, hostPath: string, body: string): void {
  const p = sandboxHostPath(sandboxRoot, hostPath);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, body);
}

function installBootstrapProbeStatStub(binDir: string): void {
  writeFileSync(
    join(binDir, "stat"),
    `#!/bin/bash
set -euo pipefail
if [ "$1" = "-c" ] && [ "$2" = "%Y" ]; then
  host="$3"
  mapped="$SANDBOX_ROOT/\${host#/}"
  if [ -f "$mapped" ]; then
    /usr/bin/stat -c %Y "$mapped"
  else
    echo 0
  fi
  exit 0
fi
exec /usr/bin/stat "$@"
`,
  );
  chmodSync(join(binDir, "stat"), 0o755);
}

function installBootstrapProbeSystemctlStub(
  binDir: string,
  opts: { activeState: "active" | "inactive"; activeEnterTimestamp: string },
): void {
  const tsLiteral = opts.activeEnterTimestamp.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  writeFileSync(
    join(binDir, "systemctl"),
    `#!/bin/bash
set -euo pipefail
if [ "$1" != "show" ]; then exit 1; fi
unit=""
prop=""
shift
while [ $# -gt 0 ]; do
  case "$1" in
    -p) prop="$2"; shift 2 ;;
    *) unit="$1"; shift ;;
  esac
done
if [ "$prop" = "ActiveState" ]; then
  echo "${opts.activeState}"
  exit 0
fi
if [ "$prop" = "ActiveEnterTimestamp" ]; then
  printf '%s' "${tsLiteral}"
  exit 0
fi
exit 1
`,
  );
  chmodSync(join(binDir, "systemctl"), 0o755);
}

function runBootstrapProbeScript(
  script: string,
  binDir: string,
  sandboxRoot: string,
): { code: number | null; stdout: string } {
  const r = spawnSync("bash", ["-c", script], {
    encoding: "utf8",
    env: {
      ...process.env,
      SANDBOX_ROOT: sandboxRoot,
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
    },
  });
  return { code: r.status, stdout: r.stdout ?? "" };
}

function probeBootstrapDecisions(opts: {
  unit: string;
  paths: string[];
  binDir: string;
  sandboxRoot: string;
  activeState: "active" | "inactive";
  activeEnterTimestamp: string;
}): Record<string, { action: "adopt" | "restart"; reason: string }> {
  installBootstrapProbeStatStub(opts.binDir);
  installBootstrapProbeSystemctlStub(opts.binDir, {
    activeState: opts.activeState,
    activeEnterTimestamp: opts.activeEnterTimestamp,
  });
  const script = renderUnitRuntimeStampBootstrapProbeScript([{ unit: opts.unit, paths: opts.paths }]);
  const ran = runBootstrapProbeScript(script, opts.binDir, opts.sandboxRoot);
  expect(ran.code).toBe(0);
  return parseUnitRuntimeStampBootstrapProbeStdout(ran.stdout);
}

describe("relayUnitRuntimeApply", () => {
  test("systemdUnitFromUnitFilePath maps unit, timer, and drop-ins", () => {
    expect(systemdUnitFromUnitFilePath("/etc/systemd/system/vpn-relay.service")).toBe("vpn-relay.service");
    expect(systemdUnitFromUnitFilePath("/etc/systemd/system/vpn-subs-sync.timer")).toBe("vpn-subs-sync.timer");
    expect(systemdUnitFromUnitFilePath("/etc/systemd/system/test-hy2.service.d/override.conf")).toBe(
      "test-hy2.service",
    );
  });

  test("entry unit file change schedules that unit for restart", () => {
    const units = entryRestartUnitsForChangedPaths(
      new Set(["/etc/systemd/system/vpn-backbone.service"]),
    );
    expect(units).toContain("vpn-backbone.service");
  });

  test("cert path change schedules tuic reload via pair apply fingerprint", async () => {
    const { ctx, config } = isolatedCtx();
    const secrets = await generateRelayPairSecrets();
    const cert = `${exitSidecarDir(ctx, "tuic")}/tuic.crt`;
    const units = exitRestartUnitsForChangedPaths(new Set([cert]), {
      renderCtx: ctx,
      config,
      secrets,
      xrayTieredBackbone: true,
    });
    expect(units).toEqual([]);
    const unit = ctx.exit.systemd.sidecarTuic;
    const material: Record<string, string> = {
      [exitSidecarConfigPath(ctx, "tuic", "json")]: "{}",
      [`/etc/systemd/system/${unit}`]: "[Service]\n",
      [`/etc/systemd/system/${unit}.d/override.conf`]: "[Service]\nKey=val\n",
      [cert]: "cert-bytes",
    };
    const pathKeys = Object.keys(material);
    const inputPaths = runtimeInputPathsForExitSidecarUnit("tuic", ctx, config, secrets, pathKeys);
    const plans = planExitSidecarUnitReloads({
      renderCtx: ctx,
      config,
      secrets,
      digestByPath: digestMapForMaterial(inputPaths, material),
      remoteStampByPath: {},
      pathKeys,
      changedPaths: new Set([cert]),
    });
    expect(plans.restart.map((p) => p.unit)).toContain(unit);
  });

  test("classifyUnitRuntimeStampAction bootstrap adopt vs restart", () => {
    expect(
      classifyUnitRuntimeStampAction({
        remote: null,
        fingerprint: "abc",
        touched: false,
        bootstrap: "adopt",
      }),
    ).toBe("adopt");
    expect(
      classifyUnitRuntimeStampAction({
        remote: null,
        fingerprint: "abc",
        touched: false,
        bootstrap: "restart",
      }),
    ).toBe("restart");
    expect(
      classifyUnitRuntimeStampAction({
        remote: "abc",
        fingerprint: "abc",
        touched: false,
      }),
    ).toBe("unchanged");
  });

  test("backbone fingerprint on exit xray excludes unrelated etc vpn-relay json", () => {
    const { ctx, config } = isolatedCtx();
    const layout = backboneLayout(ctx);
    const unrelated = "/etc/vpn-relay/xray-cdn-retzor.json";
    const paths = runtimeInputPathsForRelayBackboneUnit("exit", layout.xrayExitUnit, ctx, [unrelated], config);
    expect(paths).not.toContain(unrelated);
    expect(paths).toContain(layout.xrayExitConfigPath);
  });

  test("tiered isolated entry watchdog fingerprint omits legacy shell path", () => {
    const { ctx, config } = isolatedCtx();
    const layout = backboneLayout(ctx);
    const paths = runtimeInputPathsForRelayBackboneUnit(
      "entry",
      layout.backboneWatchdogUnit,
      ctx,
      [],
      config,
    );
    expect(paths).toContain(WATCHDOG_SCRIPT_PATH);
    expect(paths).not.toContain("/usr/local/sbin/vpn-backbone-watchdog.sh");
  });

  test("renderEnsureUnitFilesOnHostShell skips writes when content matches", () => {
    const shell = renderEnsureUnitFilesOnHostShell({
      "/etc/systemd/system/test-hy2-p2.service": "[Unit]\nDescription=x\n",
    });
    expect(shell).toContain("cmp -s");
    expect(shell).toContain("if [ ! -f ");
  });

  test("renderRuntimeStampWriteShellForUnits writes stamps for restarted units", () => {
    const shell = renderRuntimeStampWriteShellForUnits(["a.service", "b.service"], {
      "a.service": { stampPath: "/var/lib/stamps/a.applied-sha256", fingerprint: "faa" },
    });
    expect(shell).toContain("a.applied-sha256");
    expect(shell).toContain("faa");
    expect(shell).not.toContain("b.service");
  });

  test("canBootstrapUnitRuntimeStamp requires unit file on host (config alone is insufficient)", async () => {
    const { ctx, config } = isolatedCtx();
    const secrets = await generateRelayPairSecrets();
    const hy2Cfg = exitSidecarConfigPath(ctx, "hy2", "yaml");
    const paths = runtimeInputPathsForExitSidecarUnit("hy2", ctx, config, secrets, [hy2Cfg]);
    expect(canBootstrapUnitRuntimeStamp(paths, { [hy2Cfg]: sha256Hex("hy2") })).toBe(false);
    const unitFile = `/etc/systemd/system/${ctx.exit.systemd.sidecarHy2}`;
    expect(
      canBootstrapUnitRuntimeStamp(paths, {
        [hy2Cfg]: sha256Hex("hy2"),
        [unitFile]: sha256Hex("unit"),
      }),
    ).toBe(true);
  });

  test("sidecar stamp bootstrap: config without unit file restarts not adopts", async () => {
    const { ctx, config } = isolatedCtx();
    const secrets = await generateRelayPairSecrets();
    const hy2Cfg = exitSidecarConfigPath(ctx, "hy2", "yaml");
    const unit = ctx.exit.systemd.sidecarHy2;
    const pathKeys = [hy2Cfg];
    const cfgBody = "cfg-bytes";
    const digestByPath: Record<string, string | null> = { [hy2Cfg]: sha256Hex(cfgBody) };
    const sandboxRoot = mkdtempSync(join(tmpdir(), "bootstrap-probe-root-"));
    const binDir = mkdtempSync(join(tmpdir(), "bootstrap-probe-bin-"));
    try {
      writeHostPathFile(sandboxRoot, hy2Cfg, cfgBody);
      const bootstrapByUnit = probeBootstrapDecisions({
        unit,
        paths: [hy2Cfg],
        binDir,
        sandboxRoot,
        activeState: "inactive",
        activeEnterTimestamp: "",
      });
      expect(bootstrapByUnit[unit]).toEqual({ action: "restart", reason: "inactive" });

      const plans = planExitSidecarUnitReloads({
        renderCtx: ctx,
        config,
        secrets,
        digestByPath,
        remoteStampByPath: {},
        pathKeys,
        bootstrapByUnit,
      });
      expect(plans.adopt).toHaveLength(0);
      expect(plans.restart.map((p) => p.unit)).toContain(unit);
    } finally {
      rmSync(sandboxRoot, { recursive: true, force: true });
    }
  });

  test("sidecar stamp bootstrap: unparseable ActiveEnterTimestamp restarts", async () => {
    const { ctx, config } = isolatedCtx();
    const secrets = await generateRelayPairSecrets();
    const hy2Cfg = exitSidecarConfigPath(ctx, "hy2", "yaml");
    const unit = ctx.exit.systemd.sidecarHy2;
    const unitFile = `/etc/systemd/system/${unit}`;
    const pathKeys = [hy2Cfg, unitFile];
    const cfgBody = "cfg";
    const unitBody = "unit";
    const digestByPath: Record<string, string | null> = {
      [hy2Cfg]: sha256Hex(cfgBody),
      [unitFile]: sha256Hex(unitBody),
    };
    const sandboxRoot = mkdtempSync(join(tmpdir(), "bootstrap-probe-root-"));
    const binDir = mkdtempSync(join(tmpdir(), "bootstrap-probe-bin-"));
    try {
      writeHostPathFile(sandboxRoot, hy2Cfg, cfgBody);
      writeHostPathFile(sandboxRoot, unitFile, unitBody);

      for (const activeEnterTimestamp of ["", "n/a", "0"] as const) {
        const bootstrapByUnit = probeBootstrapDecisions({
          unit,
          paths: [hy2Cfg, unitFile],
          binDir,
          sandboxRoot,
          activeState: "active",
          activeEnterTimestamp,
        });
        expect(bootstrapByUnit[unit]).toEqual({ action: "restart", reason: "active-no-start-ts" });

        const plans = planExitSidecarUnitReloads({
          renderCtx: ctx,
          config,
          secrets,
          digestByPath,
          remoteStampByPath: {},
          pathKeys,
          bootstrapByUnit,
        });
        expect(plans.adopt).toHaveLength(0);
        expect(plans.restart.map((p) => p.unit)).toContain(unit);
      }
    } finally {
      rmSync(sandboxRoot, { recursive: true, force: true });
    }
  });

  test("sidecar stamp bootstrap: input newer than ActiveEnterTimestamp restarts", async () => {
    const { ctx, config } = isolatedCtx();
    const secrets = await generateRelayPairSecrets();
    const hy2Cfg = exitSidecarConfigPath(ctx, "hy2", "yaml");
    const unit = ctx.exit.systemd.sidecarHy2;
    const unitFile = `/etc/systemd/system/${unit}`;
    const pathKeys = [hy2Cfg, unitFile];
    const digestByPath: Record<string, string | null> = {
      [hy2Cfg]: sha256Hex("cfg"),
      [unitFile]: sha256Hex("unit"),
    };
    const plans = planExitSidecarUnitReloads({
      renderCtx: ctx,
      config,
      secrets,
      digestByPath,
      remoteStampByPath: {},
      pathKeys,
      bootstrapByUnit: { [unit]: { action: "restart", reason: "input-newer" } },
    });
    expect(plans.adopt).toHaveLength(0);
    expect(plans.restart.map((p) => p.unit)).toContain(unit);
  });

  test("sidecar stamp bootstrap: adopt then matching stamp yields no restarts", async () => {
    const { ctx, config } = isolatedCtx();
    const secrets = await generateRelayPairSecrets();
    const material: Record<string, string> = {};
    const remoteStampByPath: Record<string, string | null> = {};
    const bootstrapByUnit: Record<string, { action: "adopt" | "restart"; reason: string }> = {};
    const slots = managedExitSidecarSlots(config, secrets);
    const pathKeys: string[] = [];
    for (const slot of slots) {
      const unit = exitSidecarSystemdUnit(ctx, slot);
      const ext = slot === "hy2" || slot === "hy2b" ? "yaml" : "json";
      const cfg = exitSidecarConfigPath(ctx, slot, ext);
      material[cfg] = `${slot}-cfg`;
      material[`/etc/systemd/system/${unit}`] = `[Service]\n#${slot}\n`;
      pathKeys.push(cfg, `/etc/systemd/system/${unit}`);
      bootstrapByUnit[unit] = { action: "adopt", reason: "ok" };
    }
    const digestByPath = digestMapForMaterial(
      [...new Set(slots.flatMap((slot) => runtimeInputPathsForExitSidecarUnit(slot, ctx, config, secrets, pathKeys)))],
      material,
    );
    const first = planExitSidecarUnitReloads({
      renderCtx: ctx,
      config,
      secrets,
      digestByPath,
      remoteStampByPath: {},
      pathKeys,
      bootstrapByUnit,
    });
    expect(first.restart).toHaveLength(0);
    expect(first.adopt.length).toBe(slots.length);
    for (const slot of slots) {
      const unit = exitSidecarSystemdUnit(ctx, slot);
      const inputPaths = runtimeInputPathsForExitSidecarUnit(slot, ctx, config, secrets, pathKeys);
      const fingerprint = computeUnitRuntimeFingerprintFromDigests(inputPaths, (p) => digestByPath[p] ?? null);
      remoteStampByPath[unitRuntimeStampPath(ctx, unit)] = fingerprint;
    }
    const second = planExitSidecarUnitReloads({
      renderCtx: ctx,
      config,
      secrets,
      digestByPath,
      remoteStampByPath,
      pathKeys,
    });
    expect(second.restart).toHaveLength(0);
    expect(second.adopt).toHaveLength(0);
  });

  test("protected CDN units are excluded from managed runtime stamp filtering", () => {
    for (const u of ["xray-cdn-retzor.service", "nginx.service", "cdn-quota-guard.service"]) {
      expect(RELAY_PROTECTED_SYSTEMD_UNITS.has(u)).toBe(true);
    }
  });

  test("Caddyfile change is handled in pair sidecar reload (not exit systemd phase)", () => {
    const { ctx, config } = isolatedCtx();
    const caddy = `${exitSidecarDir(ctx, "selfsteal")}/Caddyfile`;
    const units = exitRestartUnitsForChangedPaths(new Set([caddy]), {
      renderCtx: ctx,
      config,
      xrayTieredBackbone: true,
    });
    expect(units).toEqual([]);
  });

  test("main sidecar config paths are deferred to stamp reload phase", async () => {
    const { ctx, config } = isolatedCtx();
    const secrets = await generateRelayPairSecrets();
    const hy2Cfg = exitSidecarConfigPath(ctx, "hy2", "yaml");
    const units = exitRestartUnitsForChangedPaths(new Set([hy2Cfg]), {
      renderCtx: ctx,
      config,
      secrets,
      xrayTieredBackbone: true,
    });
    expect(units).toEqual([]);
  });

  test("planExitSidecarUnitReloads reloads selfsteal when Caddyfile changes", async () => {
    const { ctx, config } = isolatedCtx();
    const secrets = await generateRelayPairSecrets();
    const caddy = `${exitSidecarDir(ctx, "selfsteal")}/Caddyfile`;
    const unit = ctx.exit.systemd.sidecarSelfsteal;
    const material: Record<string, string> = {
      [caddy]: "{\n}\n",
      [`/etc/systemd/system/${unit}`]: "[Service]\n",
    };
    const pathKeys = Object.keys(material);
    const inputPaths = runtimeInputPathsForExitSidecarUnit("selfsteal", ctx, config, secrets, pathKeys);
    const plans = planExitSidecarUnitReloads({
      renderCtx: ctx,
      config,
      secrets,
      digestByPath: digestMapForMaterial(inputPaths, material),
      remoteStampByPath: {},
      pathKeys,
      changedPaths: new Set([caddy]),
    });
    expect(plans.restart.map((p) => p.unit)).toContain(unit);
  });

  test("planExitSidecarUnitReloads no-op when stamp matches remote fingerprint", async () => {
    const { ctx, config } = isolatedCtx();
    const secrets = await generateRelayPairSecrets();
    const remoteStampByPath: Record<string, string | null> = {};
    const material: Record<string, string> = {};
    const slots = managedExitSidecarSlots(config, secrets);
    const pathKeys: string[] = [];
    for (const slot of slots) {
      const unit = exitSidecarSystemdUnit(ctx, slot);
      const ext = slot === "hy2" || slot === "hy2b" ? "yaml" : "json";
      const cfg = exitSidecarConfigPath(ctx, slot, ext);
      material[cfg] = "cfg";
      material[`/etc/systemd/system/${unit}`] = "[Service]\n";
      pathKeys.push(cfg, `/etc/systemd/system/${unit}`);
    }
    const digestByPath: Record<string, string | null> = {};
    for (const slot of slots) {
      const unit = exitSidecarSystemdUnit(ctx, slot);
      const inputPaths = runtimeInputPathsForExitSidecarUnit(slot, ctx, config, secrets, pathKeys);
      const fp = computeUnitRuntimeFingerprintFromDigests(inputPaths, (p) => digestMapForMaterial([p], material)[p] ?? null);
      remoteStampByPath[unitRuntimeStampPath(ctx, unit)] = fp;
      for (const p of inputPaths) {
        digestByPath[p] = material[p] !== undefined ? sha256Hex(material[p]) : null;
      }
    }
    const plans = planExitSidecarUnitReloads({
      renderCtx: ctx,
      config,
      secrets,
      digestByPath,
      remoteStampByPath,
      pathKeys,
    });
    expect(plans.restart).toHaveLength(0);
    expect(plans.adopt).toHaveLength(0);
  });

  test("planExitSidecarUnitReloads with changed hy2 also reconciles tuic stamp drift", async () => {
    const { config, secrets } = buildAdoptExistingPairFixture();
    const hy2Cfg = exitSidecarConfigPath(undefined, "hy2", "yaml");
    const tuicCfg = exitSidecarConfigPath(undefined, "tuic", "json");
    const hy2Unit = exitSidecarSystemdUnit(undefined, "hy2");
    const tuicUnit = exitSidecarSystemdUnit(undefined, "tuic");
    const pathKeys = [hy2Cfg, tuicCfg, `/etc/systemd/system/${hy2Unit}`, `/etc/systemd/system/${tuicUnit}`];
    const digestByPath: Record<string, string | null> = {
      [hy2Cfg]: sha256Hex("hy2-new"),
      [tuicCfg]: sha256Hex("tuic-stable"),
      [`/etc/systemd/system/${hy2Unit}`]: sha256Hex("u-hy2"),
      [`/etc/systemd/system/${tuicUnit}`]: sha256Hex("u-tuic"),
    };
    const tuicFp = computeUnitRuntimeFingerprintFromDigests(
      runtimeInputPathsForLegacyExitSidecarUnit("tuic", pathKeys),
      (p) => digestByPath[p] ?? null,
    );
    const plans = planExitSidecarUnitReloads({
      renderCtx: undefined,
      config,
      secrets,
      digestByPath,
      remoteStampByPath: {
        [unitRuntimeStampPath(undefined, tuicUnit)]: "stale-stamp-not-matching",
      },
      pathKeys,
      changedPaths: new Set([hy2Cfg]),
    });
    expect(plans.restart.map((p) => p.unit)).toContain(hy2Unit);
    expect(plans.restart.map((p) => p.unit)).toContain(tuicUnit);
    expect(plans.restart.map((p) => p.unit)).not.toContain("test-xray-exit.service");
  });

  test("exit rollback restarts isolated hy2 sidecar and clears runtime stamp", async () => {
    const { ctx, config } = isolatedCtx();
    const secrets = await generateRelayPairSecrets();
    const hy2Cfg = exitSidecarConfigPath(ctx, "hy2", "yaml");
    const unit = ctx.exit.systemd.sidecarHy2;
    const changed = new Set([hy2Cfg]);
    expect(exitRollbackRestartUnitsForChangedPaths(changed, { renderCtx: ctx, config, secrets })).toContain(unit);
    const script = buildRelayRollbackScript("bk", "exit", config, secrets, {
      changedPaths: changed,
      renderCtx: ctx,
      xrayTieredBackbone: true,
    });
    expect(script).toContain(unit);
    expect(script).toContain("systemctl restart");
    expect(script).toContain("unit-runtime");
  });

  test("legacy exit rollback maps test-hy2 config path", () => {
    const { config, secrets } = buildAdoptExistingPairFixture();
    const changed = new Set(["/opt/vpn-manager/test-hy2/config.yaml"]);
    expect(exitRollbackRestartUnitsForChangedPaths(changed, { secrets, config })).toContain(
      legacyExitSidecarUnitForSlot("hy2"),
    );
    const script = buildRelayRollbackScript("bk", "exit", config, secrets, { changedPaths: changed });
    expect(script).toContain("test-hy2.service");
    const dockerScript = buildRelayRollbackScript("bk", "exit", config, secrets, {
      changedPaths: changed,
      dockerE2e: true,
    });
    expect(dockerScript).toContain("test-hy2.service");
    expect(dockerScript).toContain("systemctl restart");
  });

  test("rollback includes unit when entry unit file changed", () => {
    const { config, secrets } = buildAdoptExistingPairFixture();
    const changed = new Set(["/etc/systemd/system/vpn-relay.service"]);
    const script = buildRelayRollbackScript("t", "entry", config, secrets, { changedPaths: changed });
    expect(script).toContain("vpn-relay.service");
    expect(script).toContain("systemctl restart");
  });

  test("exitChangedTouchesManagedSidecar ignores unrelated docker exit paths", () => {
    const { config, secrets } = buildAdoptExistingPairFixture();
    const e2eOnly = new Set(["/opt/vpn-manager/test-xray-exit/config.json"]);
    expect(exitChangedTouchesManagedSidecar(e2eOnly, undefined, config, secrets)).toBe(false);
    const hy2 = new Set(["/opt/vpn-manager/test-hy2/config.yaml"]);
    expect(exitChangedTouchesManagedSidecar(hy2, undefined, config, secrets)).toBe(true);
  });

  test("exit backbone fingerprint includes udp-tls cert and key", () => {
    const { ctx } = isolatedCtx();
    const layout = backboneLayout(ctx);
    const cert = `${layout.exitEtc}/udp-tls.crt`;
    const key = `${layout.exitEtc}/udp-tls.key`;
    const paths = runtimeInputPathsForRelayBackboneUnit("exit", layout.xrayExitUnit, ctx, [cert, key]);
    expect(paths).toContain(cert);
    expect(paths).toContain(key);
    const udpPaths = runtimeInputPathsForRelayBackboneUnit("exit", layout.backboneUdpExitUnit, ctx, [cert, key]);
    expect(udpPaths).toContain(cert);
    expect(udpPaths).toContain(key);
  });
});