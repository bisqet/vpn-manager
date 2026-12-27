import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { renderDetachedBridgeRestartScript } from "./repointMgmtTunnels";

describe("renderDetachedBridgeRestartScript", () => {
  test("wrapper executes decoded inner script (not empty stdin)", () => {
    const inner = `#!/usr/bin/env bash
set -euo pipefail
echo INNER_SCRIPT_RAN > /tmp/vpnmgr-bridge-inner-test.marker
exit 0
`;
    const wrapper = renderDetachedBridgeRestartScript(inner);
    const dir = mkdtempSync(join(tmpdir(), "bridge-wrap-"));
    const wrapperPath = join(dir, "wrapper.sh");
    writeFileSync(wrapperPath, wrapper, { mode: 0o755 });
    const marker = "/tmp/vpnmgr-bridge-inner-test.marker";
    try {
      spawnSync("rm", ["-f", marker]);
    } catch {
      /* ignore */
    }

    const fakeBin = join(dir, "bin");
    mkdirSync(fakeBin, { recursive: true });
    writeFileSync(
      join(fakeBin, "systemctl"),
      `#!/bin/sh
case "$1" in
  is-active) exit 0 ;;
  restart) exit 0 ;;
  show)
    if [ "$2" = "-p" ] && [ "$3" = "ActiveState" ]; then echo inactive; fi
    exit 0 ;;
esac
exit 0
`,
      { mode: 0o755 },
    );
    writeFileSync(
      join(fakeBin, "systemd-run"),
      "#!/bin/sh\nexit 0\n",
      { mode: 0o755 },
    );

    const res = spawnSync("bash", [wrapperPath], {
      env: {
        ...process.env,
        PATH: `${fakeBin}:/usr/bin:/bin`,
      },
    });

    expect(res.status).toBe(0);
    expect(res.stdout.toString()).toContain("BRIDGE_REPOINT_OK");
    const probe = spawnSync("test", ["-f", marker]);
    expect(probe.status).toBe(0);
    spawnSync("rm", ["-f", marker]);
  });
});