import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  renderMgmtBridgeRepointDetachedJobScript,
  renderMgmtBridgeRepointScheduleScript,
} from "../vpn/mgmtTunnelConfig";
import { waitForLocalSshBanner } from "./repointMgmtTunnels";

describe("mgmt bridge repoint renderers", () => {
  test("schedule script validates config and prints BRIDGE_REPOINT_SCHEDULED", () => {
    const script = renderMgmtBridgeRepointScheduleScript({
      repointId: "p99-test",
      bridgeConfigJson: '{"log":{}}',
    });
    expect(script).toContain("BRIDGE_REPOINT_SKIP=not_installed");
    expect(script).toContain("run -test");
    expect(script).toContain("BRIDGE_REPOINT_SCHEDULED repoint_id=p99-test");
    expect(script).not.toContain("for i in $(seq 1 45)");
  });

  test("detached job writes status on success path", () => {
    const job = renderMgmtBridgeRepointDetachedJobScript("p99-test");
    expect(job).toContain("BRIDGE_REPOINT_OK");
    expect(job).toContain("OLD_PID");
    expect(job).toContain("pid_unchanged");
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

describe("renderMgmtBridgeRepointScheduleScript (fake root)", () => {
  test("exits early when bridge unit missing", () => {
    const script = renderMgmtBridgeRepointScheduleScript({
      repointId: "unit-missing",
      bridgeConfigJson: "{}",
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