import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { connect, createServer, type AddressInfo } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  renderMgmtBridgeRepointDetachedJobScript,
  renderMgmtBridgeRepointScheduleScript,
  renderPanelConnectionEstablishedBashFunction,
} from "../vpn/mgmtTunnelConfig";
import {
  renderRemoteBridgeRepointStatusWaitScript,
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
    expect(script).toContain("rm -f /etc/vpn-manager-mgmt/repoint-*.status");
    expect(script).toContain("rm -f /etc/vpn-manager-mgmt/repoint-*.sh");
    expect(script).toContain("rm -f /etc/vpn-manager-mgmt/bridge.json.repoint-bak-*");
    expect(script).not.toMatch(/systemd-run[^\n]*&\s*$/m);
  });

  test("renderRemoteBridgeRepointStatusWaitScript polls status file", () => {
    const script = renderRemoteBridgeRepointStatusWaitScript("p1-abc", 12);
    expect(script).toContain("repoint-p1-abc.status");
    expect(script).toContain("BRIDGE_REPOINT_OK");
    expect(script).toContain("BRIDGE_REPOINT_FAIL=");
    expect(script).toContain("seq 1 12");
    expect(renderRemoteBridgeRepointStatusWaitScript("p1", 150)).toContain("seq 1 150");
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

  test("detached job writes status on success path", () => {
    const job = renderMgmtBridgeRepointDetachedJobScript("p99-test");
    expect(job).toContain("BRIDGE_REPOINT_OK");
    expect(job).toContain("OLD_PID");
    expect(job).toContain("pid_unchanged");
    expect(job).toContain("panel_connection_established");
    expect(job).toContain("panel_unreachable");
    expect(job).toContain("getent ahosts");
    expect(job).toContain('dport = ":$port"');
  });

  test(
    "panel_connection_established detects real established TCP to dst:port",
    async () => {
    const hasSs = spawnSync("bash", ["-c", "command -v ss >/dev/null"]);
    if (hasSs.status !== 0) return;

    const server = createServer((socket) => {
      socket.on("data", () => undefined);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const port = (server.address() as AddressInfo).port;
    const client = connect(port, "127.0.0.1");
    await new Promise<void>((resolve, reject) => {
      client.once("error", reject);
      client.once("connect", () => resolve());
    });

    const fn = renderPanelConnectionEstablishedBashFunction(5);
    const okRes = spawnSync("bash", [
      "-c",
      `set -euo pipefail
${fn}
panel_connection_established 127.0.0.1 ${port}
echo OK`,
    ]);
    expect(okRes.status).toBe(0);
    expect(okRes.stdout.toString()).toContain("OK");

    const badPort = port < 65535 ? port + 1 : port - 1;
    const fnFast = renderPanelConnectionEstablishedBashFunction(1);
    const failRes = spawnSync("bash", [
      "-c",
      `set -euo pipefail
${fnFast}
if panel_connection_established 127.0.0.1 ${badPort}; then exit 2; fi
echo FAIL_OK`,
    ]);
    expect(failRes.status).toBe(0);
    expect(failRes.stdout.toString()).toContain("FAIL_OK");

    client.destroy();
    server.close();
    },
    15_000,
  );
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