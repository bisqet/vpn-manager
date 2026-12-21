import { describe, expect, test } from "bun:test";
import { withDefaultRelayConfig } from "./defaults";
import { generateRelayPairSecrets } from "./keys";
import { renderEntryRelayFiles, renderExitRelayFiles } from "./renderRelayBundle";
import { renderRelayBundle } from "./renderRelayBundle";
import { withDefaultRelayConfig as def } from "./defaults";
import { backboneWatchdogStep, initBackboneWatchdogState } from "./xrayTieredBackbone/backboneWatchdog";
import {
  buildDefaultBackboneLadder,
  ladderAfterTier2Provision,
  parseBackboneLadderJson,
} from "./xrayTieredBackbone/ladder";
import { defaultSslipDomainForExit, resolveTier2TlsPlan } from "./xrayTieredBackbone/tier2Domain";
import { probeableBackboneTiers } from "./xrayTieredBackbone/tiers";
import { usesXrayTieredBackbone } from "./xrayTieredBackbone/transport";
import { activeCdnFallback } from "./cdnFallback/schema";

const ENTRY_IP = "203.0.113.10";
const EXIT_IP = "198.51.100.20";

describe("xray tiered backbone", () => {
  test("default sslip.io tier2 with pinned exit IP in outbound", async () => {
    const config = withDefaultRelayConfig({
      name: "lab",
      entryAddresses: { ipv4: ENTRY_IP },
      exitAddresses: { ipv4: EXIT_IP },
    });
    const secrets = await generateRelayPairSecrets();
    const entry = JSON.parse(
      renderEntryRelayFiles(config, secrets).files["/etc/vpn-relay/backbone.json"]!,
    );
    const t2 = entry.outbounds.find((o: { tag: string }) => o.tag === "tier2-xhttp-tls");
    expect(t2).toBeDefined();
    expect(t2.settings.vnext[0].address).toBe(EXIT_IP);
    expect(t2.streamSettings.tlsSettings.serverName).toBe("198-51-100-20.sslip.io");
    const plan = resolveTier2TlsPlan(config);
    expect(plan?.exitIpPinned).toBe(EXIT_IP);
    expect(defaultSslipDomainForExit(EXIT_IP)).toBe("198-51-100-20.sslip.io");
  });

  test("graceful tier2 skip when sslip fails and no custom domain", async () => {
    const config = withDefaultRelayConfig({
      name: "lab",
      entryAddresses: { ipv4: ENTRY_IP },
      exitAddresses: { ipv4: EXIT_IP },
    });
    const ladder = ladderAfterTier2Provision(config, false);
    expect(ladder).not.toContain("tier2-xhttp-tls");
    expect(ladder).toContain("tier1-reality");
    const secrets = await generateRelayPairSecrets();
    const script =
      renderExitRelayFiles(config, secrets).files["/usr/local/sbin/vpn-backbone-tier2-cert.sh"]!;
    expect(script).toContain("LADDER_SKIP");
  });

  test("custom domain tier2 with pinned exit IP", async () => {
    const config = withDefaultRelayConfig({
      name: "lab",
      entryAddresses: { ipv4: ENTRY_IP },
      exitAddresses: { ipv4: EXIT_IP, tlsName: "vpn.example.com" },
      sidecarTls: { verified: true, domain: "vpn.example.com" },
    });
    const secrets = await generateRelayPairSecrets();
    const entry = JSON.parse(
      renderEntryRelayFiles(config, secrets).files["/etc/vpn-relay/backbone.json"]!,
    );
    const t2 = entry.outbounds.find((o: { tag: string }) => o.tag === "tier2-xhttp-tls");
    expect(t2.settings.vnext[0].address).toBe(EXIT_IP);
    expect(t2.streamSettings.tlsSettings.serverName).toBe("vpn.example.com");
  });

  test("tier6 CDN wired when configured and omitted when absent", async () => {
    const base = {
      name: "lab",
      entryAddresses: { ipv4: ENTRY_IP },
      exitAddresses: { ipv4: EXIT_IP },
    };
    const secrets = await generateRelayPairSecrets();
    const noCdn = buildDefaultBackboneLadder(withDefaultRelayConfig(base));
    expect(noCdn).not.toContain("tier6-cdn");

    const withCdn = withDefaultRelayConfig({
      ...base,
      cdnFallback: {
        enabled: true,
        provider: "custom",
        deliveryDomain: "edge.example.com",
        xhttpPath: "/assets/v2/feed",
        xrayCdnListenHost: "127.0.0.1",
        xrayCdnListenPort: 20443,
      },
    });
    expect(activeCdnFallback(withCdn)).toBeTruthy();
    const ladder = buildDefaultBackboneLadder(withCdn);
    expect(ladder).toContain("tier6-cdn");
    const entry = JSON.parse(
      renderEntryRelayFiles(withCdn, secrets).files["/etc/vpn-relay/backbone.json"]!,
    );
    expect(entry.outbounds.some((o: { tag: string }) => o.tag === "tier6-cdn")).toBe(true);
  });

  test("watchdog never probes tier6 and supports blind CDN switch", () => {
    const ladder = buildDefaultBackboneLadder(
      def({
        name: "x",
        entryAddresses: { ipv4: ENTRY_IP },
        exitAddresses: { ipv4: EXIT_IP },
        cdnFallback: {
          enabled: true,
          provider: "custom",
          deliveryDomain: "edge.example.com",
          xhttpPath: "/p",
          xrayCdnListenHost: "127.0.0.1",
          xrayCdnListenPort: 20443,
        },
      }),
    );
    expect(probeableBackboneTiers(ladder)).not.toContain("tier6-cdn");

    let st = initBackboneWatchdogState(ladder, (t) => t === "tier1-reality");
    let step = backboneWatchdogStep(ladder, st, () => false);
    st = step.state;
    step = backboneWatchdogStep(ladder, st, () => false);
    expect(step.blindCdnSwitch).toBe(true);
    expect(step.switchedTo).toBe("tier6-cdn");
    expect(step.probedTiers).not.toContain("tier6-cdn");
  });

  test("watchdog.py uses full adrules table and event logging paths", async () => {
    const config = withDefaultRelayConfig({
      name: "lab",
      entryAddresses: { ipv4: ENTRY_IP },
      exitAddresses: { ipv4: EXIT_IP },
    });
    const secrets = await generateRelayPairSecrets();
    const py = renderEntryRelayFiles(config, secrets).files["/usr/local/lib/vpn-backbone/watchdog.py"]!;
    expect(py).toContain("def hot_swap_tier");
    expect(py).toContain('"adrules"');
    expect(py).toContain('"lsrules"');
    expect(py).toContain("events.jsonl");
    expect(py).toContain("CDN_RECOVERY_S");
    expect(py).toContain("PROBE_TIMEOUT_S");
  });

  test("tier1-reality outbound has no mux and TCP outbounds have sockopt", async () => {
    const config = withDefaultRelayConfig({
      name: "lab",
      entryAddresses: { ipv4: ENTRY_IP },
      exitAddresses: { ipv4: EXIT_IP },
    });
    const secrets = await generateRelayPairSecrets();
    const entry = JSON.parse(
      renderEntryRelayFiles(config, secrets).files["/etc/vpn-relay/backbone.json"]!,
    );
    const t1 = entry.outbounds.find((o: { tag: string }) => o.tag === "tier1-reality");
    expect(t1.mux).toBeUndefined();
    expect(t1.streamSettings.sockopt.tcpKeepAliveIdle).toBe(25);
    const rules = entry.routing.rules.map((r: { ruleTag?: string }) => r.ruleTag).filter(Boolean);
    expect(rules).toContain("probe-tier1");
    expect(rules).toContain("active-backbone");
  });

  test("backward compatibility: adopted pairs keep rathole bundle", async () => {
    const config = withDefaultRelayConfig({
      name: "legacy",
      entryAddresses: { ipv4: ENTRY_IP },
      exitAddresses: { ipv4: EXIT_IP },
      adoption: {},
    });
    expect(usesXrayTieredBackbone(config)).toBe(false);
    const secrets = await generateRelayPairSecrets();
    const entry = renderEntryRelayFiles(config, secrets);
    expect(entry.files["/etc/vpn-relay/rathole-server.toml"]).toBeDefined();
    expect(entry.files["/etc/vpn-relay/backbone.json"]).toBeUndefined();
  });

  test("new pair renders xray backbone and not rathole server", async () => {
    const config = withDefaultRelayConfig({
      name: "new",
      entryAddresses: { ipv4: ENTRY_IP },
      exitAddresses: { ipv4: EXIT_IP },
    });
    expect(usesXrayTieredBackbone(config)).toBe(true);
    const secrets = await generateRelayPairSecrets();
    const bundle = renderRelayBundle(config, secrets);
    expect(bundle.files["/etc/vpn-relay/backbone.json"]).toBeDefined();
    expect(bundle.files["/etc/vpn-relay/rathole-server.toml"]).toBeUndefined();
    expect(bundle.files["/etc/systemd/system/vpn-backbone.service"]).toContain("xray run");
    const ladder = parseBackboneLadderJson(bundle.files["/etc/vpn-relay/backbone-ladder.json"]!);
    expect(ladder[0]).toBe("tier1-reality");
  });
});