import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import {
  classifyListenerPidOwner,
  parseExecStartConfigPath,
  parseSsListenerPid,
  parseSystemdMainPid,
  parseTier2PortOwnerProbe,
  renderProbe12083OwnerScript,
} from "./tier2PortHandover";

describe("tier2 port owner parse helpers", () => {
  test("parses real ss and systemctl formats from Pair-1 exit", () => {
    const ssLine = 'LISTEN 0 128 127.0.0.1:12083 users:(("xray",pid=912,fd=8))';
    expect(parseSsListenerPid(ssLine)).toBe(912);
    expect(parseSystemdMainPid("MainPID=912\n")).toBe(912);
    const execStart =
      "exec /usr/local/bin/xray run -c /etc/vpn-relay/backbone.json";
    expect(parseExecStartConfigPath(execStart)).toBe("/etc/vpn-relay/backbone.json");
    expect(
      classifyListenerPidOwner({
        listenerPid: 912,
        legacyMainPid: 912,
        isolatedMainPids: [12001],
      }),
    ).toBe("legacy");
    expect(
      classifyListenerPidOwner({
        listenerPid: 12001,
        legacyMainPid: 912,
        isolatedMainPids: [12001],
      }),
    ).toBe("isolated");
    expect(
      classifyListenerPidOwner({
        listenerPid: 555,
        legacyMainPid: 912,
        isolatedMainPids: [12001],
      }),
    ).toBe("foreign");
    expect(
      classifyListenerPidOwner({
        listenerPid: null,
        legacyMainPid: 912,
        isolatedMainPids: [12001],
      }),
    ).toBe("free");
    expect(
      classifyListenerPidOwner({
        listenerPid: null,
        legacyMainPid: 912,
        isolatedMainPids: [12001],
        listenerLineWithoutPid: true,
      }),
    ).toBe("unknown");
  });
});

describe("tier2 probe script (bash)", () => {
  test("classifies legacy owner when ss omits unit name but MainPID matches", () => {
    const dir = mkdtempSync("/tmp/tier2-probe-");
    writeFileSync(
      join(dir, "ss"),
      `#!/bin/bash
echo 'LISTEN 0 128 127.0.0.1:12083 users:(("xray",pid=912,fd=8))'
`,
    );
    writeFileSync(
      join(dir, "systemctl"),
      `#!/bin/bash
args="$*"
if [[ "$args" == *"MainPID"* ]] && [[ "$args" == *"vpn-backbone-xray-exit.service"* ]] && [[ "$args" != *"vpn-backbone-xray-exit-bb-"* ]]; then
  echo 912
  exit 0
fi
if [[ "$args" == *"MainPID"* ]] && [[ "$args" == *"vpn-backbone-xray-exit-bb-1-2.service"* ]]; then
  echo 0
  exit 0
fi
exit 0
`,
    );
    chmodSync(join(dir, "ss"), 0o755);
    chmodSync(join(dir, "systemctl"), 0o755);
    const script = renderProbe12083OwnerScript({
      legacyUnit: "vpn-backbone-xray-exit.service",
      isolatedExitUnits: ["vpn-backbone-xray-exit-bb-1-2.service"],
    }).replace(/^#!\/bin\/bash\n/, "");
    const run = spawnSync("bash", ["-c", script], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${dir}:${process.env.PATH ?? ""}` },
    });
    expect(run.status).toBe(0);
    expect(parseTier2PortOwnerProbe(run.stdout ?? "")).toBe("legacy");
  });
});