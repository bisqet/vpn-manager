import { beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import {
  legacyExitNonTier2ListenPorts,
  legacyExitXrayBackupPath,
  parseTier2PortOwnerProbe,
  renderHandoverReleaseAndRestoreScript,
  renderLegacyExitStripTier2Script,
  renderProbe12083OwnerScript,
  renderProbeTier2ThroughNginxScript,
  stripTier2InboundFromLegacyExitXrayJson,
  STALE_LEGACY_EXIT_XRAY_DECOY_PATH,
} from "./tier2PortHandover";
import { TIER2_XHTTP_INTERNAL_PORT } from "../xrayTieredBackbone/constants";

const LIVE_CFG = "/etc/vpn-relay/backbone.json";
const REPO_ROOT = join(import.meta.dir, "../../../../..");

function resolveXrayBinary(): string {
  const bin = join(REPO_ROOT, "tools/xray/xray");
  if (!existsSync(bin)) {
    const dl = spawnSync("bun", ["run", "download-xray"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      env: process.env,
    });
    if (dl.status !== 0) {
      throw new Error(`download-xray failed: ${dl.stderr || dl.stdout}`);
    }
  }
  if (!existsSync(bin)) {
    throw new Error(`xray binary missing at ${bin}`);
  }
  return bin;
}

function minimalXrayDoc(extraInbounds: object[]): object {
  return {
    log: { loglevel: "warning" },
    inbounds: [
      ...extraInbounds,
      {
        tag: "tier1-reality-in",
        listen: "127.0.0.1",
        port: 24789,
        protocol: "dokodemo-door",
        settings: { address: "127.0.0.1" },
      },
    ],
    outbounds: [{ tag: "direct", protocol: "freedom" }],
  };
}

function sampleLiveJson(): string {
  return `${JSON.stringify(
    minimalXrayDoc([
      {
        tag: "tier2-xhttp-in",
        listen: "127.0.0.1",
        port: TIER2_XHTTP_INTERNAL_PORT,
        protocol: "dokodemo-door",
        settings: { address: "127.0.0.1" },
        streamSettings: { xhttpSettings: { path: "/cdn-cgi/trace" } },
      },
    ]),
    null,
    2,
  )}\n`;
}

function installFakeBinaries(
  dir: string,
  state: {
    legacyMainPid: number;
    isolatedMainPid: number;
    listenerPid: number | "nopid";
    curlCode: number;
    curlBody: string;
    curlHdr: string;
  },
  xrayBin: string,
  legacyConfigPath: string = LIVE_CFG,
): void {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  try {
    symlinkSync(xrayBin, join(bin, "xray"));
  } catch {
    writeFileSync(join(bin, "xray"), readFileSync(xrayBin));
    chmodSync(join(bin, "xray"), 0o755);
  }
  const listenerPid =
    state.listenerPid === "nopid" ? "nopid" : String(state.listenerPid);
  writeFileSync(
    join(bin, "ss"),
    `#!/bin/bash
if [[ "$*" == *"sport = :12083"* ]]; then
  pid=${listenerPid === "nopid" ? 0 : listenerPid}
  if [ "$pid" -gt 0 ] 2>/dev/null; then
    echo "LISTEN 0 128 127.0.0.1:12083 users:((\\"xray\\",pid=$pid,fd=8))"
  elif [ "${listenerPid}" = "nopid" ]; then
    echo "LISTEN 0 128 127.0.0.1:12083 users:((\\"xray\\",fd=8))"
  fi
  exit 0
fi
if [[ "$*" == *"sport = :24789"* ]]; then
  echo "LISTEN 0 128 127.0.0.1:24789 users:((\\"xray\\",pid=${state.legacyMainPid},fd=9))"
  exit 0
fi
`,
  );
  writeFileSync(
    join(bin, "systemctl"),
    `#!/bin/bash
args="$*"
if [[ "$args" == *"MainPID"* ]] && [[ "$args" == *"vpn-backbone-xray-exit-bb-1-2.service"* ]]; then echo "${state.isolatedMainPid}"; exit 0; fi
if [[ "$args" == *"MainPID"* ]] && [[ "$args" == *"vpn-backbone-xray-exit.service"* ]] && [[ "$args" != *"bb-"* ]]; then echo "${state.legacyMainPid}"; exit 0; fi
if [[ "$args" == *"ExecStart"* ]] && [[ "$args" == *"vpn-backbone-xray-exit.service"* ]]; then
  echo "/usr/local/bin/xray run -c ${legacyConfigPath}"
  exit 0
fi
if [[ "$1" = "restart" ]]; then exit 0; fi
if [[ "$1" = "stop" ]]; then exit 0; fi
if [[ "$1" = "disable" ]]; then exit 0; fi
exit 0
`,
  );
  writeFileSync(
    join(bin, "curl"),
    `#!/bin/bash
hdr=""
body=""
fmt=""
while [ $# -gt 0 ]; do
  case "$1" in
    -D) hdr="$2"; shift 2;;
    -o) body="$2"; shift 2;;
    -w) fmt="$2"; shift 2;;
    *) shift;;
  esac
done
printf '%s' "${state.curlBody}" > "$body"
printf '%s\\n' "${state.curlHdr}" > "$hdr"
printf '%s' "${state.curlCode}"
exit 0
`,
  );
  for (const f of ["ss", "systemctl", "curl"]) {
    chmodSync(join(bin, f), 0o755);
  }
}

function runScript(script: string, sandboxRoot: string): { code: number | null; stdout: string; stderr: string } {
  const r = spawnSync("bash", ["-c", script.replace(/^#!\/bin\/bash\n/, "")], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${join(sandboxRoot, "bin")}:${process.env.PATH ?? ""}` },
  });
  return { code: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

describe("tier2 handover generated scripts (bash sandbox)", () => {
  let xrayBin: string;

  beforeAll(() => {
    xrayBin = resolveXrayBinary();
  });

  test("probe classifies legacy, isolated, foreign, unknown", () => {
    const probe = renderProbe12083OwnerScript({
      legacyUnit: "vpn-backbone-xray-exit.service",
      isolatedExitUnits: ["vpn-backbone-xray-exit-bb-1-2.service"],
    });
    const dir = mkdtempSync("/tmp/tier2-probe-");
    for (const [label, listenerPid, isolatedMainPid, want] of [
      ["legacy", 912, 0, "legacy"],
      ["isolated", 13001, 13001, "isolated"],
      ["foreign", 555, 0, "foreign"],
      ["free", 0, 0, "free"],
    ] as const) {
      installFakeBinaries(
        dir,
        {
          legacyMainPid: 912,
          isolatedMainPid,
          listenerPid,
          curlCode: 403,
          curlBody: "x",
          curlHdr: "content-type: text/plain",
        },
        xrayBin,
      );
      const run = runScript(probe, dir);
      expect(run.code).toBe(0);
      expect(parseTier2PortOwnerProbe(run.stdout), label).toBe(want);
    }
    installFakeBinaries(
      dir,
      {
        legacyMainPid: 912,
        isolatedMainPid: 0,
        listenerPid: "nopid",
        curlCode: 403,
        curlBody: "x",
        curlHdr: "content-type: text/plain",
      },
      xrayBin,
    );
    const unknownRun = runScript(probe, dir);
    expect(parseTier2PortOwnerProbe(unknownRun.stdout)).toBe("unknown");
  });

  test("strip script passes xray run -test with .json temp suffix", () => {
    const root = mkdtempSync("/tmp/tier2-strip-xray-");
    const etc = join(root, "etc/vpn-relay");
    const stateDir = join(root, "var/lib/vpn-manager/legacy-conversion/pair-1");
    mkdirSync(etc, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    const cfgPath = join(etc, "backbone.json");
    const json = sampleLiveJson();
    writeFileSync(cfgPath, json);
    installFakeBinaries(
      root,
      {
        legacyMainPid: 912,
        isolatedMainPid: 0,
        listenerPid: 912,
        curlCode: 403,
        curlBody: "x",
        curlHdr: "content-type: text/plain",
      },
      xrayBin,
      cfgPath,
    );
    const stripped = stripTier2InboundFromLegacyExitXrayJson(json);
    const backupPath = join(stateDir, "legacy-exit-xray-pre-tier2-strip.json");
    const script = renderLegacyExitStripTier2Script({
      pairId: 1,
      legacyUnit: "vpn-backbone-xray-exit.service",
      strippedJson: stripped,
      configPath: cfgPath,
    }).replaceAll(legacyExitXrayBackupPath(1), backupPath);
    const run = runScript(script, root);
    expect(run.code).toBe(0);
    const after = readFileSync(cfgPath, "utf8");
    expect(() => JSON.parse(after)).not.toThrow();
    expect(after).not.toContain("tier2-xhttp-in");
    const prove = spawnSync(xrayBin, ["run", "-test", "-c", cfgPath], { encoding: "utf8" });
    expect(prove.status).toBe(0);
  });

  test("restore script is idempotent when legacy owns :12083 and config matches backup", () => {
    const root = mkdtempSync("/tmp/tier2-restore-");
    const etc = join(root, "etc/vpn-relay");
    const stateDir = join(root, "var/lib/vpn-manager/legacy-conversion/pair-1");
    mkdirSync(etc, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    const cfgPath = join(etc, "backbone.json");
    const backupPath = join(stateDir, "legacy-exit-xray-pre-tier2-strip.json");
    const json = sampleLiveJson();
    writeFileSync(cfgPath, json);
    writeFileSync(backupPath, json);

    const sim = {
      legacyMainPid: 912,
      isolatedMainPid: 0,
      listenerPid: 912 as number | "nopid",
      curlCode: 403,
      curlBody: "baseline-bytes",
      curlHdr: "content-type: application/octet-stream",
    };
    installFakeBinaries(root, sim, xrayBin);

    const probe = renderProbe12083OwnerScript({
      legacyUnit: "vpn-backbone-xray-exit.service",
      isolatedExitUnits: ["vpn-backbone-xray-exit-bb-1-2.service"],
    });
    const tierPorts = legacyExitNonTier2ListenPorts(json);
    const script = renderHandoverReleaseAndRestoreScript({
      pairId: 1,
      legacyUnit: "vpn-backbone-xray-exit.service",
      configPath: cfgPath,
      isolatedExitUnits: ["vpn-backbone-xray-exit-bb-1-2.service"],
      probeScript: probe,
      legacyTierListenPorts: tierPorts,
    }).replaceAll(
      "/var/lib/vpn-manager/legacy-conversion/pair-1/legacy-exit-xray-pre-tier2-strip.json",
      backupPath,
    );

    const first = runScript(script, root);
    expect(first.code).toBe(0);
    const second = runScript(script, root);
    expect(second.code).toBe(0);
    expect(readFileSync(cfgPath, "utf8")).toBe(json);
  });

  test("strip removes tier2 inbound only (JSON round-trip)", () => {
    const raw = `${JSON.stringify(
      minimalXrayDoc([
        { tag: "tier1-reality-in", port: 24789 },
        { tag: "tier2-xhttp-in", port: TIER2_XHTTP_INTERNAL_PORT },
        { tag: "free1-ss2022-in", port: 24444 },
      ]),
      null,
      2,
    )}\n`;
    const stripped = stripTier2InboundFromLegacyExitXrayJson(raw);
    expect(stripped).toContain('"tier1-reality-in"');
    expect(stripped).not.toContain("tier2-xhttp-in");
    expect(() => JSON.parse(stripped)).not.toThrow();
    expect(STALE_LEGACY_EXIT_XRAY_DECOY_PATH).toContain("/etc/vpn-backbone/");
  });

  test("tier2 nginx probe record and verify rejects 5xx and 404", () => {
    const dir = mkdtempSync("/tmp/tier2-nginx-");
    installFakeBinaries(
      dir,
      {
        legacyMainPid: 912,
        isolatedMainPid: 0,
        listenerPid: 912,
        curlCode: 503,
        curlBody: "err",
        curlHdr: "",
      },
      xrayBin,
    );
    const record = renderProbeTier2ThroughNginxScript(2083, "exit.example.test", "/cdn-cgi/trace", "record");
    const bad = runScript(record, dir);
    expect(bad.code).not.toBe(0);

    installFakeBinaries(
      dir,
      {
        legacyMainPid: 912,
        isolatedMainPid: 0,
        listenerPid: 912,
        curlCode: 404,
        curlBody: "missing",
        curlHdr: "",
      },
      xrayBin,
    );
    const bad404 = runScript(
      renderProbeTier2ThroughNginxScript(2083, "exit.example.test", "/cdn-cgi/trace", "record"),
      dir,
    );
    expect(bad404.code).not.toBe(0);

    installFakeBinaries(
      dir,
      {
        legacyMainPid: 912,
        isolatedMainPid: 0,
        listenerPid: 912,
        curlCode: 403,
        curlBody: "same-body",
        curlHdr: "content-type: text/plain",
      },
      xrayBin,
    );
    const goodRecord = runScript(
      renderProbeTier2ThroughNginxScript(2083, "exit.example.test", "/cdn-cgi/trace", "record"),
      dir,
    );
    expect(goodRecord.code).toBe(0);
    const bodyB64 = spawnSync("bash", ["-c", `printf '%s' 'same-body' | head -c 96 | base64 -w 0`], {
      encoding: "utf8",
    }).stdout?.trim();
    const baseline = {
      path: "/cdn-cgi/trace",
      httpCode: 403,
      bodyB64: bodyB64 ?? "",
      headerLine: "content-type: text/plain",
    };
    const verify = runScript(
      renderProbeTier2ThroughNginxScript(2083, "exit.example.test", "/cdn-cgi/trace", "verify", baseline),
      dir,
    );
    expect(verify.code).toBe(0);
  });
});