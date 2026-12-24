import { describe, expect, test } from "bun:test";
import {
  buildExitHealthProbeScript,
  buildExitTieredDetectionShell,
  buildRelayApplyHealthGateScript,
  parseExitHealthProbeOutput,
} from "./healthProbe";
import {
  XRAY_BACKBONE_CONFIG_PATH,
  XRAY_BACKBONE_EXIT_LEGACY_CONFIG_PATH,
  XRAY_BACKBONE_EXIT_SYSTEMD_UNIT,
} from "./xrayTieredBackbone/constants";

test("parseExitHealthProbeOutput", () => {
  const p = parseExitHealthProbeOutput("BACKBONE=v6\nV6_OK=1\nV4_OK=1\nDETAIL=ok\n");
  expect(p.backboneActive).toBe("v6");
  expect(p.backboneV6Healthy).toBe(true);
});

describe("buildExitHealthProbeScript", () => {
  test("tiered detection recognizes rendered config, legacy path, and exit systemd unit", () => {
    const detection = buildExitTieredDetectionShell();
    expect(detection).toContain(XRAY_BACKBONE_CONFIG_PATH);
    expect(detection).toContain(XRAY_BACKBONE_EXIT_LEGACY_CONFIG_PATH);
    expect(detection).toContain(XRAY_BACKBONE_EXIT_SYSTEMD_UNIT);
  });

  test("uses exit xray systemd unit on tiered path, not legacy vpn-relay", () => {
    const script = buildExitHealthProbeScript({
      entryIpv4: "203.0.113.10",
      controlPort: 24680,
    });
    expect(script).toContain(`systemctl is-active --quiet ${XRAY_BACKBONE_EXIT_SYSTEMD_UNIT}`);
    expect(script).not.toMatch(/tiered_exit=1\].*vpn-relay\.service/s);
    expect(script).toContain("vpn-relay.service");
  });

  test("xrayTieredBackbone forces tiered_exit without requiring backbone.json on disk", () => {
    const script = buildExitHealthProbeScript({
      entryIpv4: "203.0.113.10",
      controlPort: 24680,
      xrayTieredBackbone: true,
    });
    expect(script).toContain("tiered_exit=1");
    expect(script).not.toContain(XRAY_BACKBONE_EXIT_LEGACY_CONFIG_PATH);
    expect(script).not.toContain(`list-unit-files ${XRAY_BACKBONE_EXIT_SYSTEMD_UNIT}`);
    expect(script).toContain(XRAY_BACKBONE_EXIT_SYSTEMD_UNIT);
  });

  test("skips vpn-fast requirement when unit file is absent", () => {
    const script = buildExitHealthProbeScript({ entryIpv4: "203.0.113.10", controlPort: 24680 });
    expect(script).toContain("list-unit-files vpn-fast.service");
    expect(script).toContain("fast_ok=1");
  });

  test("tiered exit marks fast_ok without checking vpn-fast.service", () => {
    const script = buildExitHealthProbeScript({
      entryIpv4: "203.0.113.10",
      controlPort: 24680,
      xrayTieredBackbone: true,
    });
    const tieredBranch = script.split("else\n  systemctl is-active")[0] ?? "";
    expect(tieredBranch).toContain('if [ "$tiered_exit" = 1 ]; then');
    expect(tieredBranch).toContain("fast_ok=1");
    expect(tieredBranch).not.toContain("vpn-fast.service");
  });

  test("tiered exit skips rathole control-port probes", () => {
    const script = buildExitHealthProbeScript({
      entryIpv4: "203.0.113.10",
      controlPort: 24680,
      xrayTieredBackbone: true,
    });
    expect(script).toContain('if [ "$tiered_exit" != 1 ]; then');
    expect(script).toContain("probe_v6=${v6_ok:-na}");
    expect(script).not.toMatch(/tiered_exit=1\][\s\S]*probe_stack v6/s);
  });
});

describe("buildRelayApplyHealthGateScript exit tiered", () => {
  test("tiered gate checks relay and fast only (no v4/v6 rathole probes)", () => {
    const s = buildRelayApplyHealthGateScript("exit", {
      entryIpv4: "203.0.113.10",
      controlPort: 24680,
      xrayTieredBackbone: true,
    });
    expect(s).toContain("relay:1");
    expect(s).toContain("tiered=1");
    expect(s).not.toContain("exit fast unhealthy");
    expect(s).not.toContain("missing BACKBONE");
    expect(s).not.toContain("V6_OK=1");
    expect(s).toContain("tiered_exit=1");
  });

  test("legacy rathole gate still requires backbone stack and probes", () => {
    const s = buildRelayApplyHealthGateScript("exit", {
      entryIpv4: "203.0.113.10",
      controlPort: 24680,
    });
    expect(s).toContain("missing BACKBONE");
    expect(s).toContain("V6_OK=1");
    expect(s).toContain("vpn-relay.service");
  });
});