import { describe, expect, test } from "bun:test";
import { DEFAULT_RATHOLE_SERVICES, withDefaultRelayConfig } from "./defaults";
import { generateRelayPairSecrets } from "./keys";
import { buildExitRelayApplyPhases } from "./applyPhases";
import {
  buildStopLegacyExitVpnFastBeforeXrayShell,
  exitRestartUnitsForChangedPaths,
} from "./relayApplyPaths";
import { renderExitRelayFiles } from "./renderRelayBundle";
import {
  FAST_EXIT_SS_PORT,
  renderExitFastJson,
  usesRatholeFastExit,
} from "./singboxFast";
import {
  RU_HUB_SOCKS_PORT,
  XRAY_BACKBONE_CONFIG_PATH,
  XRAY_BACKBONE_EXIT_SYSTEMD_UNIT,
} from "./xrayTieredBackbone/constants";
import { renderExitBackboneXray } from "./xrayTieredBackbone/renderBackboneXray";
const ENTRY_IP = "203.0.113.10";
const EXIT_IP = "198.51.100.20";

function localTcpListenPortsFromExitBackbone(backboneJson: string): number[] {
  const doc = JSON.parse(backboneJson) as { inbounds?: { listen?: string; port?: number }[] };
  const ports: number[] = [];
  for (const ib of doc.inbounds ?? []) {
    const listen = ib.listen ?? "";
    if (listen !== "127.0.0.1" && listen !== "::1" && listen !== "localhost") continue;
    if (typeof ib.port === "number") ports.push(ib.port);
  }
  return ports;
}

function ssListenPortsFromExitFast(fastJson: string): number[] {
  const doc = JSON.parse(fastJson) as { inbounds?: { type?: string; listen?: string; listen_port?: number }[] };
  const ports: number[] = [];
  for (const ib of doc.inbounds ?? []) {
    if (ib.type !== "shadowsocks") continue;
    if (ib.listen !== "127.0.0.1") continue;
    if (typeof ib.listen_port === "number") ports.push(ib.listen_port);
  }
  return ports;
}

describe("tiered exit localhost port assignment", () => {
  test("tiered backbone ru-hub uses RU_HUB_SOCKS_PORT", async () => {
    const config = withDefaultRelayConfig({
      name: "lab",
      backboneTransport: "xray-tiered",
      entryAddresses: { ipv4: ENTRY_IP },
      exitAddresses: { ipv4: EXIT_IP },
    });
    const secrets = await generateRelayPairSecrets();
    const backbone = renderExitBackboneXray(config, secrets, DEFAULT_RATHOLE_SERVICES, { tier2: null });
    const ports = localTcpListenPortsFromExitBackbone(backbone);
    expect(ports).toContain(RU_HUB_SOCKS_PORT);
    const ruHub = JSON.parse(backbone).inbounds.find((i: { tag: string }) => i.tag === "ru-hub");
    expect(ruHub.port).toBe(RU_HUB_SOCKS_PORT);
  });

  test("tiered exit fast.json has no shadowsocks on FAST_EXIT_SS_PORT", async () => {
    const config = withDefaultRelayConfig({
      name: "lab",
      backboneTransport: "xray-tiered",
      entryAddresses: { ipv4: ENTRY_IP },
      exitAddresses: { ipv4: EXIT_IP },
    });
    const secrets = await generateRelayPairSecrets();
    expect(usesRatholeFastExit(config)).toBe(false);
    const fast = renderExitFastJson(config, secrets, config.backbone!, "v4");
    expect(ssListenPortsFromExitFast(fast)).toEqual([]);
    expect(renderExitRelayFiles(config, secrets).files["/etc/vpn-relay/fast.json"]).toBeUndefined();
  });

  test("no collision between rendered tiered backbone and exit fast path", async () => {
    const config = withDefaultRelayConfig({
      name: "lab",
      backboneTransport: "xray-tiered",
      entryAddresses: { ipv4: ENTRY_IP },
      exitAddresses: { ipv4: EXIT_IP },
    });
    const secrets = await generateRelayPairSecrets();
    const bundle = renderExitRelayFiles(config, secrets);
    const backbone = bundle.files[XRAY_BACKBONE_CONFIG_PATH]!;
    const fast = renderExitFastJson(config, secrets, config.backbone!, "v4");
    const backboneLocals = new Set(localTcpListenPortsFromExitBackbone(backbone));
    for (const p of ssListenPortsFromExitFast(fast)) {
      expect(backboneLocals.has(p)).toBe(false);
    }
  });

  test("classic rathole exit SS uses FAST_EXIT_SS_PORT and is separate from tiered ru-hub constant", async () => {
    const config = withDefaultRelayConfig({
      name: "ipv4",
      backboneTransport: "rathole",
      entryAddresses: {
        ipv4: ENTRY_IP,
        wanInterface: "eth0",
      },
      exitAddresses: { ipv4: EXIT_IP, wanInterface: "eth0" },
      sidecarTls: {
        verified: true,
        domain: "sub.example.com",
        certPath: "/etc/certs/fullchain.pem",
        keyPath: "/etc/certs/privkey.pem",
        entryCertPath: "/etc/le/fullchain.pem",
        entryKeyPath: "/etc/le/privkey.pem",
      },
    });
    const secrets = await generateRelayPairSecrets();
    expect(usesRatholeFastExit(config)).toBe(true);
    const fast = renderExitFastJson(config, secrets, config.backbone!, "v4");
    expect(ssListenPortsFromExitFast(fast)).toEqual([FAST_EXIT_SS_PORT]);
    expect(FAST_EXIT_SS_PORT).toBe(RU_HUB_SOCKS_PORT);
  });
});

describe("tiered exit apply frees 10881 before Xray starts", () => {
  test("stop legacy vpn-fast shell stops and disables vpn-fast.service", () => {
    const shell = buildStopLegacyExitVpnFastBeforeXrayShell();
    expect(shell).toContain(RU_HUB_SOCKS_PORT.toString());
    expect(shell).toContain("systemctl stop 'vpn-fast.service'");
    expect(shell).toContain("systemctl disable 'vpn-fast.service'");
  });

  test("tiered exit backbone apply runs stop vpn-fast before xray exit restart", () => {
    const phases = buildExitRelayApplyPhases({
      backupStamp: "t",
      backupPaths: [],
      xrayTieredBackbone: true,
      changedPaths: new Set([XRAY_BACKBONE_CONFIG_PATH]),
    });
    const systemd = phases.find((p) => p.id === "systemd")!.script;
    const stopIdx = systemd.indexOf("systemctl stop 'vpn-fast.service'");
    const xrayIdx = systemd.indexOf(`systemctl restart '${XRAY_BACKBONE_EXIT_SYSTEMD_UNIT}'`);
    expect(stopIdx).toBeGreaterThanOrEqual(0);
    expect(xrayIdx).toBeGreaterThan(stopIdx);
  });

  test("tiered exit does not schedule vpn-fast restart for nat-only changes", () => {
    const units = exitRestartUnitsForChangedPaths(new Set(["/usr/local/sbin/vpn-fast-nat.sh"]), {
      xrayTieredBackbone: true,
    });
    expect(units).not.toContain("vpn-fast.service");
  });
});