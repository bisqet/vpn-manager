import { describe, expect, test } from "bun:test";
import { renderSidecarReloadScript } from "./relaySidecarAuth";
import {
  buildExitSidecarConfigUploadFiles,
  exitSidecarAppliedStampPath,
  planExitSidecarRoutingReload,
} from "./relayRoutingExitApply";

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

  test("planExitSidecarRoutingReload skips upload but restarts when applied stamp is stale", () => {
    const hy2Path = "/opt/vpn-manager/test-hy2/config.yaml";
    const localSha = "abc123";
    const uploadFiles = [{ remotePath: hy2Path, content: "listen: 443\n" }];
    const { filesToUpload, reloadTargets } = planExitSidecarRoutingReload({
      uploadFiles,
      localDigestByPath: { [hy2Path]: localSha },
      remoteConfigDigestByPath: { [hy2Path]: localSha },
      remoteAppliedStampByConfigPath: { [hy2Path]: null },
      renderCtx: undefined,
      includeVision: false,
      includeExitXray: false,
    });
    expect(filesToUpload).toHaveLength(0);
    expect(reloadTargets).toHaveLength(1);
    expect(reloadTargets[0]?.unit).toBe("test-hy2.service");
    expect(reloadTargets[0]?.configSha256).toBe(localSha);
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