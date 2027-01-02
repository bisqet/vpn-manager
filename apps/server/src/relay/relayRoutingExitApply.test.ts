import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildProfileSshTarget } from "../vpn/mgmtTunnelTransport";
import type { SshExecFn } from "../vpn/sshExec";
import { parseSidecarReloadScriptMarkers, renderSidecarReloadScript } from "./relaySidecarAuth";
import { sha256Hex } from "../vpn/sshSftp";
import {
  buildExitSidecarConfigUploadFiles,
  exitSidecarAppliedStampPath,
  planExitSidecarRoutingReload,
  exitSidecarRoutingReloadRemoteScript,
  readRemoteAppliedStampByConfigPath,
} from "./relayRoutingExitApply";
import { renderExitSidecarReloadScriptForDesiredState } from "./relaySidecarReloadPlan";

describe("relayRoutingExitApply", () => {
  test("buildExitSidecarConfigUploadFiles assigns numeric SFTP modes, never functions", () => {
    const rendered: Record<string, string> = {
      "/opt/vpn-manager/test-hy2/config.yaml": "listen: 443\n",
      "/opt/vpn-manager/test-tuic/config.json": '{"inbounds":[]}',
    };
    const files = buildExitSidecarConfigUploadFiles(
      [
        "/opt/vpn-manager/test-hy2/config.yaml",
        "/opt/vpn-manager/test-tuic/config.json",
        "/opt/vpn-manager/test-missing/config.json",
      ],
      rendered,
    );
    expect(files).toHaveLength(2);
    for (const f of files) {
      expect(typeof f.mode).toBe("number");
      expect(Number.isInteger(f.mode)).toBe(true);
      expect(f.mode === 0o600 || f.mode === 0o644 || f.mode === 0o755).toBe(true);
    }
    expect(files.find((f) => f.remotePath.includes("hy2"))?.mode).toBe(0o600);
    expect(files.find((f) => f.remotePath.includes("tuic"))?.mode).toBe(0o600);
  });

  test("renderSidecarReloadScript restarts only requested units", () => {
    const script = renderSidecarReloadScript({
      unitsToRestart: ["relay-hy2.service", "relay-tuic.service"],
    });
    expect(script).toContain("relay-hy2.service");
    expect(script).toContain("relay-tuic.service");
    expect(script).not.toContain("test-hy2-b.service");
  });

  test("renderSidecarReloadScript no-op when nothing to restart", () => {
    const script = renderSidecarReloadScript({ unitsToRestart: [] });
    expect(script).toContain("exit 0");
    expect(script).not.toContain("systemctl");
  });

  test("planExitSidecarRoutingReload skips upload and restart when only applied stamp is stale", () => {
    const hy2Path = "/opt/vpn-manager/test-hy2/config.yaml";
    const localSha = "abc123";
    const uploadFiles = [{ remotePath: hy2Path, content: "listen: 443\n" }];
    const { filesToUpload, reloadTargets, stampOnlyTargets } = planExitSidecarRoutingReload({
      uploadFiles,
      localDigestByPath: { [hy2Path]: localSha },
      remoteConfigDigestByPath: { [hy2Path]: localSha },
      remoteAppliedStampByConfigPath: { [hy2Path]: null },
      renderCtx: undefined,
      includeVision: false,
      includeExitXray: false,
    });
    expect(filesToUpload).toHaveLength(0);
    expect(reloadTargets).toHaveLength(0);
    expect(stampOnlyTargets).toHaveLength(1);
    expect(stampOnlyTargets[0]?.unit).toBe("test-hy2.service");
    expect(stampOnlyTargets[0]?.configSha256).toBe(localSha);
  });

  test("planExitSidecarRoutingReload skips upload and restart when config and stamp match", () => {
    const hy2Path = "/opt/vpn-manager/test-hy2/config.yaml";
    const localSha = "def456";
    const uploadFiles = [{ remotePath: hy2Path, content: "yaml" }];
    const { filesToUpload, reloadTargets } = planExitSidecarRoutingReload({
      uploadFiles,
      localDigestByPath: { [hy2Path]: localSha },
      remoteConfigDigestByPath: { [hy2Path]: localSha },
      remoteAppliedStampByConfigPath: { [hy2Path]: localSha },
      renderCtx: undefined,
      includeVision: false,
      includeExitXray: false,
    });
    expect(filesToUpload).toHaveLength(0);
    expect(reloadTargets).toHaveLength(0);
  });

  test("exitSidecarAppliedStampPath derives stamp filename from config path", () => {
    expect(exitSidecarAppliedStampPath("/opt/vpn-manager/test-hy2/config.yaml")).toBe(
      "/opt/vpn-manager/test-hy2/config.yaml.applied-sha256",
    );
  });

  test("readRemoteAppliedStampByConfigPath returns one digest per path when bash reads multiple stamps", async () => {
    const base = mkdtempSync(join(tmpdir(), "exit-stamp-read-"));
    const hy2Path = join(base, "hy2", "config.yaml");
    const tuicPath = join(base, "tuic", "config.json");
    const missingPath = join(base, "missing", "config.json");
    mkdirSync(join(base, "hy2"), { recursive: true });
    mkdirSync(join(base, "tuic"), { recursive: true });
    mkdirSync(join(base, "missing"), { recursive: true });

    const hy2Sha = "a".repeat(64);
    const tuicSha = "b".repeat(64);
    writeFileSync(`${hy2Path}.applied-sha256`, `${hy2Sha}\n`);
    writeFileSync(`${tuicPath}.applied-sha256`, `${tuicSha}\r\n`);

    const configPaths = [hy2Path, tuicPath, missingPath];
    const sshExec: SshExecFn = async ({ remoteScript }) => {
      const r = spawnSync("bash", ["-c", remoteScript], { encoding: "utf8" });
      return {
        code: r.status ?? 1,
        stdout: r.stdout ?? "",
        stderr: r.stderr ?? "",
      };
    };
    const dummyTarget = {
      host: "127.0.0.1",
      port: 22,
      user: "test",
      credential: { kind: "password" as const, password: "x" },
    };

    const stamps = await readRemoteAppliedStampByConfigPath(sshExec, dummyTarget, configPaths);
    expect(stamps).toEqual({
      [hy2Path]: hy2Sha,
      [tuicPath]: tuicSha,
      [missingPath]: null,
    });
  });

  test("renderExitSidecarReloadScriptForDesiredState matches routing reloadTargets digests", () => {
    const hy2Path = "/opt/vpn-manager/test-hy2/config.yaml";
    const content = "listen: 443\n";
    const localSha = sha256Hex(content);
    const script = renderExitSidecarReloadScriptForDesiredState({
      rendered: { [hy2Path]: content },
      renderCtx: undefined,
      includeVision: false,
      includeExitXray: false,
    });
    const { reloadTargets } = planExitSidecarRoutingReload({
      uploadFiles: [{ remotePath: hy2Path, content }],
      localDigestByPath: { [hy2Path]: localSha },
      remoteConfigDigestByPath: {},
      remoteAppliedStampByConfigPath: {},
      renderCtx: undefined,
      includeVision: false,
      includeExitXray: false,
    });
    expect(reloadTargets[0]?.configSha256).toBe(localSha);
    expect(script).toContain(localSha);
    expect(script).toContain("test-hy2.service");
  });

  test("parseSidecarReloadScriptMarkers splits restarted and skipped units", () => {
    const parsed = parseSidecarReloadScriptMarkers(
      "noise\nRESTARTED test-hy2.service\nSKIPPED_MISSING test-tuic.service\n",
    );
    expect(parsed.restartedUnits).toEqual(["test-hy2.service"]);
    expect(parsed.skippedUnits).toEqual(["test-tuic.service"]);
  });

  test("renderSidecarReloadScript reloadTargets emits restart/skip markers under mocked systemctl", () => {
    const runDir = mkdtempSync(join(tmpdir(), "reload-script-"));
    const presentConfig = join(runDir, "present.yaml");
    const missingConfig = join(runDir, "missing.json");
    writeFileSync(presentConfig, "present\n");
    try {
      const script = renderSidecarReloadScript({
        reloadTargets: [
          {
            unit: "present.service",
            configPath: presentConfig,
            configSha256: "abc",
          },
          {
            unit: "missing.service",
            configPath: missingConfig,
            configSha256: "def",
          },
        ],
      });
      expect(script).toContain("RESTARTED present.service");
      expect(script).toContain("SKIPPED_MISSING missing.service");
      const wrapper = `systemctl() {
  if [ "$1" = "cat" ]; then
    case "$2" in
      'present.service') return 0 ;;
      *) return 1 ;;
    esac
  fi
  return 0
}
${script.replace("#!/bin/bash\n", "")}`;
      const r = spawnSync("bash", ["-c", wrapper], { encoding: "utf8" });
      expect(r.status).toBe(0);
      const parsed = parseSidecarReloadScriptMarkers(r.stdout);
      expect(parsed.restartedUnits).toEqual(["present.service"]);
      expect(parsed.skippedUnits).toEqual(["missing.service"]);
    } finally {
      rmSync(runDir, { recursive: true, force: true });
    }
  });

  test("routing exit reload runs the stamp-writing script instead of docker activate", () => {
    const script = exitSidecarRoutingReloadRemoteScript(
      "/usr/local/sbin/vpn-relay-reload-sidecars-p1.sh",
    );
    expect(script).toContain("/usr/local/sbin/vpn-relay-reload-sidecars-p1.sh");
    expect(script).not.toContain("e2e-relay-activate.sh");
  });

  test("renderSidecarReloadScript with reloadTargets writes stamp and does not swallow systemctl failures", () => {
    const script = renderSidecarReloadScript({
      reloadTargets: [
        {
          unit: "test-hy2.service",
          configPath: "/opt/vpn-manager/test-hy2/config.yaml",
          configSha256: "deadbeef",
        },
      ],
    });
    expect(script).toContain("config.yaml.applied-sha256");
    expect(script).toContain("deadbeef");
    expect(script).toContain("exit 1");
    expect(script).not.toContain("|| true");
    expect(script).toContain("systemctl try-reload-or-restart");
  });
});