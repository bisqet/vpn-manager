import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  renderMgmtBridgeRepointDetachedJobScript,
  renderMgmtBridgeRepointScheduleScript,
  renderWriteRepointAckScript,
} from "../vpn/mgmtTunnelConfig";
import {
  renderReadRepointStatusScript,
  renderRemoteSshBannerWaitScript,
  waitForLocalSshBanner,
} from "./repointMgmtTunnels";

describe("mgmt bridge repoint renderers", () => {
  test("schedule script validates config and prints BRIDGE_REPOINT_SCHEDULED", () => {
    const script = renderMgmtBridgeRepointScheduleScript({
      repointId: "p99-test",
      bridgeConfigJson: '{"log":{}}',
      panelDialHost: "panel.example.test",
      panelDialPort: 24443,
    });
    expect(script).toContain("BRIDGE_REPOINT_SKIP=not_installed");
    expect(script).toContain("run -test");
    expect(script).toContain("bridge.repoint-new-p99-test.json");
    expect(script).toContain("BRIDGE_REPOINT_SCHEDULED repoint_id=p99-test");
    expect(script).toContain("repoint-p99-test.status");
    expect(script).toContain("idempotent=1");
    expect(script).toContain("flock -w");
    expect(script).toContain("repoint-p99-test.lock");
    expect(script).toContain("RESUME=0");
    expect(script).not.toContain("rm -f /etc/vpn-manager-mgmt/repoint-*.sh");
    expect(script).not.toMatch(/systemd-run[^\n]*&\s*$/m);
  });

  test("renderReadRepointStatusScript reads status file when present", () => {
    const script = renderReadRepointStatusScript("p1-abc");
    expect(script).toContain("repoint-p1-abc.status");
  });

  test("renderWriteRepointAckScript creates ack marker", () => {
    const script = renderWriteRepointAckScript("p1-abc");
    expect(script).toContain("repoint-p1-abc.ack");
    expect(script).toContain("REPOINT_ACK_OK");
  });

  test("renderRemoteSshBannerWaitScript uses wall-clock deadline", () => {
    const script = renderRemoteSshBannerWaitScript(22_100, 45);
    expect(script).toContain("DEADLINE=");
    expect(script).toContain("date +%s");
    expect(script).not.toContain("seq 1 25");
  });

  test("schedule temp config path ends with .json (xray format check)", () => {
    const script = renderMgmtBridgeRepointScheduleScript({
      repointId: "fmt-test",
      bridgeConfigJson: '{"log":{"loglevel":"warning"},"inbounds":[],"outbounds":[],"routing":{"domainStrategy":"AsIs","rules":[]}}',
      panelDialHost: "panel.example.test",
      panelDialPort: 24443,
    });
    expect(script).toMatch(/bridge\.repoint-new-fmt-test\.json/);
    const xrayPath = [join(process.cwd(), "tools/xray/xray"), "/usr/local/bin/xray", "/usr/bin/xray"].find(
      (p) => existsSync(p),
    );
    if (!xrayPath) return;
    const dir = mkdtempSync(join(tmpdir(), "repoint-xray-"));
    const cfgPath = join(dir, "bridge.repoint-test.json");
    const minimal = '{"log":{"loglevel":"warning"},"inbounds":[],"outbounds":[{"tag":"tunnel","protocol":"blackhole"}],"routing":{"domainStrategy":"AsIs","rules":[]}}';
    writeFileSync(cfgPath, minimal);
    const res = spawnSync(xrayPath, ["run", "-test", "-c", cfgPath]);
    expect(res.status).toBe(0);
  });

  test("detached job waits for ack then writes status", () => {
    const job = renderMgmtBridgeRepointDetachedJobScript("p99-test");
    expect(job).toContain("BRIDGE_REPOINT_OK");
    expect(job).toContain("ACK_FILE");
    expect(job).toContain("ack_timeout");
    expect(job).toContain("host=");
    expect(job).not.toContain("panel_connection_established");
  });
});

describe("waitForLocalSshBanner", () => {
  test("returns true when probe succeeds within timeout", async () => {
    let calls = 0;
    const ok = await waitForLocalSshBanner(async () => {
      calls += 1;
      return calls >= 2;
    }, 22_222, 5_000);
    expect(ok).toBe(true);
    expect(calls).toBeGreaterThanOrEqual(2);
  });

  test("returns false when probe never succeeds", async () => {
    const ok = await waitForLocalSshBanner(async () => false, 12_345, 1_200);
    expect(ok).toBe(false);
  });
});

function rewriteRepointScheduleForRoot(script: string, root: string): string {
  const mgmt = join(root, "etc/vpn-manager-mgmt");
  return script
    .replaceAll("/etc/vpn-manager-mgmt", mgmt)
    .replaceAll("/usr/local/bin/xray", join(root, "bin/xray"))
    .replaceAll("/usr/bin/xray", join(root, "bin/xray-missing"));
}

function installRepointScheduleHarness(root: string, systemdRunExit: number) {
  const mgmt = join(root, "etc/vpn-manager-mgmt");
  mkdirSync(mgmt, { recursive: true });
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    join(bin, "xray"),
    "#!/bin/sh\nexit 0\n",
    { mode: 0o755 },
  );
  writeFileSync(
    join(bin, "systemctl"),
    "#!/bin/sh\ncase \"$1\" in\ncat) exit 0;;\nshow) echo MainPID=42; exit 0;;\nesac\nexit 0\n",
    { mode: 0o755 },
  );
  writeFileSync(
    join(bin, "systemd-run"),
    `#!/bin/sh\nexit ${systemdRunExit}\n`,
    { mode: 0o755 },
  );
}

describe("renderMgmtBridgeRepointScheduleScript resume behaviour", () => {
  test("resume with existing backup swaps in new config and keeps backup bytes", () => {
    const root = mkdtempSync(join(tmpdir(), "repoint-resume-"));
    installRepointScheduleHarness(root, 0);
    const mgmt = join(root, "etc/vpn-manager-mgmt");
    writeFileSync(join(mgmt, "bridge.json"), '{"live":"old"}');
    writeFileSync(join(mgmt, "bridge.json.repoint-bak-behave-test"), "BACKUP_BYTES");
    const script = rewriteRepointScheduleForRoot(
      renderMgmtBridgeRepointScheduleScript({
        repointId: "behave-test",
        bridgeConfigJson: '{"live":"new"}',
        panelDialHost: "panel.example.test",
        panelDialPort: 24443,
      }),
      root,
    );
    const path = join(root, "run.sh");
    writeFileSync(path, script, { mode: 0o755 });
    const res = spawnSync("bash", [path], {
      env: { ...process.env, PATH: `${join(root, "bin")}:${process.env.PATH}` },
    });
    expect(res.status).toBe(0);
    expect(readFileSync(join(mgmt, "bridge.json"), "utf8")).toContain('"new"');
    expect(readFileSync(join(mgmt, "bridge.json.repoint-bak-behave-test"), "utf8")).toBe("BACKUP_BYTES");
  });

  test("failed systemd-run restores old config and removes backup", () => {
    const root = mkdtempSync(join(tmpdir(), "repoint-fail-"));
    installRepointScheduleHarness(root, 1);
    const mgmt = join(root, "etc/vpn-manager-mgmt");
    writeFileSync(join(mgmt, "bridge.json"), '{"live":"old"}');
    const script = rewriteRepointScheduleForRoot(
      renderMgmtBridgeRepointScheduleScript({
        repointId: "fail-test",
        bridgeConfigJson: '{"live":"new"}',
        panelDialHost: "panel.example.test",
        panelDialPort: 24443,
      }),
      root,
    );
    const path = join(root, "run.sh");
    writeFileSync(path, script, { mode: 0o755 });
    const res = spawnSync("bash", [path], {
      env: { ...process.env, PATH: `${join(root, "bin")}:${process.env.PATH}` },
    });
    expect(res.status).toBe(1);
    expect(readFileSync(join(mgmt, "bridge.json"), "utf8")).toContain('"old"');
    expect(existsSync(join(mgmt, "bridge.json.repoint-bak-fail-test"))).toBe(false);
    expect(existsSync(join(mgmt, "repoint-fail-test.sh"))).toBe(false);
  });
});

describe("renderMgmtBridgeRepointScheduleScript (fake root)", () => {
  test("exits early when bridge unit missing", () => {
    const script = renderMgmtBridgeRepointScheduleScript({
      repointId: "unit-missing",
      bridgeConfigJson: "{}",
      panelDialHost: "panel.example.test",
      panelDialPort: 24443,
    });
    const dir = mkdtempSync(join(tmpdir(), "repoint-sched-"));
    const path = join(dir, "run.sh");
    writeFileSync(path, script, { mode: 0o755 });
    const fakeBin = join(dir, "bin");
    mkdirSync(fakeBin, { recursive: true });
    writeFileSync(
      join(fakeBin, "systemctl"),
      "#!/bin/sh\ncase \"$1\" in cat) exit 1 ;; esac\nexit 0\n",
      { mode: 0o755 },
    );
    const res = spawnSync("bash", [path], {
      env: { ...process.env, PATH: `${fakeBin}:/usr/bin:/bin` },
    });
    expect(res.status).toBe(0);
    expect(res.stdout.toString()).toContain("BRIDGE_REPOINT_SKIP=not_installed");
  });
});