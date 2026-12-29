import { describe, expect, test } from "bun:test";
import { renderSidecarReloadScript } from "./relaySidecarAuth";
import { buildExitSidecarConfigUploadFiles } from "./relayRoutingExitApply";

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
});