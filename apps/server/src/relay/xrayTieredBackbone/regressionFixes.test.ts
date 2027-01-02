import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { withDefaultRelayConfig } from "../defaults";
import { generateRelayPairSecrets } from "../keys";
import { ensureCdnFallbackSecrets } from "../cdnFallback/secrets";
import { renderXrayCdnJson } from "../cdnFallback/render";
import { renderEntryRelayFiles, renderExitRelayFiles } from "../renderRelayBundle";
import { buildWatchdogAdrulesPayload } from "./backboneAvailability";
import { buildWatchdogRoutingRules } from "./backboneRouting";
import {
  BACKBONE_UDP_HY2_LISTEN_PORT,
  BACKBONE_UDP_TUIC_LISTEN_PORT,
  UDP_BRIDGE_HY2_SOCKS_PORT,
  UDP_BRIDGE_TUIC_SOCKS_PORT,
  XRAY_BACKBONE_ACTIVE_ROUTING_PATH,
} from "./constants";
import { parseBackboneLadderDoc } from "./ladder";
import { TIER5_REVERSE_BRIDGE_INBOUND_TAG } from "./constants";
import { backboneTier6CdnVlessUuid, backboneVlessUuidFromSyncKey } from "./vlessUuid";
import { renderXrayTieredEntryFiles } from "./renderBundle";
import { resolvePersistedHealthyActiveTier, resolveRenderedActiveTier } from "./backboneRouting";
import { buildLegacyRelayRenderContext } from "../relayRenderContext";
import { exitSidecarForwardRoutingRule } from "./renderBackboneXray";
import { renderBackboneWatchdogPy } from "./renderWatchdog";

const ENTRY_IP = "203.0.113.10";
const EXIT_IP = "198.51.100.20";

describe("xray tiered backbone regression (post PR #82)", () => {
  test("exit local-* freedom outbounds allow loopback redirect (finalRules)", async () => {
    const config = withDefaultRelayConfig({
      name: "lab",
      entryAddresses: { ipv4: ENTRY_IP },
      exitAddresses: { ipv4: EXIT_IP, tlsName: "exit.example.com" },
    });
    const secrets = await generateRelayPairSecrets();
    const exit = JSON.parse(
      renderExitRelayFiles(config, secrets).files["/etc/vpn-relay/backbone.json"]!,
    ) as {
      outbounds: Array<{ tag: string; protocol: string; settings: Record<string, unknown> }>;
    };
    const localHy2 = exit.outbounds.find((o) => o.tag === "local-hy2");
    expect(localHy2?.settings.finalRules).toEqual([{ action: "allow" }]);
    expect(localHy2?.settings.redirect).toBe("127.0.0.1:443");
  });

  test("exit sidecar forward rules match loopback IP and port (not bare public :443)", async () => {
    const config = withDefaultRelayConfig({
      name: "lab",
      entryAddresses: { ipv4: ENTRY_IP },
      exitAddresses: { ipv4: EXIT_IP, tlsName: "exit.example.com" },
    });
    const secrets = await generateRelayPairSecrets();
    const exit = JSON.parse(
      renderExitRelayFiles(config, secrets).files["/etc/vpn-relay/backbone.json"]!,
    ) as {
      routing: { rules: Array<{ inboundTag?: string[]; ip?: string[]; port?: number; outboundTag?: string }> };
    };
    const tier1Hy2Rule = exit.routing.rules.find(
      (r) =>
        r.outboundTag === "local-hy2" &&
        r.port === 443 &&
        r.inboundTag?.includes("tier1-reality-in"),
    );
    expect(tier1Hy2Rule?.ip).toEqual(["127.0.0.1"]);

    const bare443 = exit.routing.rules.find(
      (r) => r.port === 443 && r.outboundTag?.startsWith("local-") && !r.ip?.length,
    );
    expect(bare443).toBeUndefined();

    expect(exitSidecarForwardRoutingRule({ inboundTag: ["tier1-reality-in"], port: 443, outboundTag: "local-hy2" })).toEqual({
      type: "field",
      inboundTag: ["tier1-reality-in"],
      ip: ["127.0.0.1"],
      port: 443,
      outboundTag: "local-hy2",
    });
  });

  test("watchdog grace python helpers pass unittest", () => {
    const pyDir = join(import.meta.dir);
    const res = Bun.spawnSync(
      ["python3", "-m", "unittest", "discover", "-s", pyDir, "-p", "watchdog_grace_test.py"],
      { cwd: pyDir, stdout: "pipe", stderr: "pipe" },
    );
    if (res.exitCode !== 0) {
      throw new Error(
        `watchdog_grace_test failed: ${res.stderr.toString()}\n${res.stdout.toString()}`,
      );
    }
  });

  test("watchdog python requires HTTPS probe for xray tiers", () => {
    const py = renderBackboneWatchdogPy();
    expect(py).toContain("WATCHDOG_HTTPS_PROBE_URL");
    expect(py).toContain("TIER_REQUIRES_HTTPS_PROBE");
    expect(py).toContain("probe_active_path");
    expect(py).toContain("WATCHDOG_TIER5_GRACE_S");
    expect(py).toContain("in_tier5_failover_grace");
    expect(py).toContain("bump_failover_grace");
  });

  test("exit tier5-reverse-tunnel: direct before local-* outbounds; catch-all to direct", async () => {
    const config = withDefaultRelayConfig({
      name: "lab",
      entryAddresses: { ipv4: ENTRY_IP },
      exitAddresses: { ipv4: EXIT_IP, tlsName: "exit.example.com" },
    });
    const secrets = await generateRelayPairSecrets();
    const exit = JSON.parse(
      renderExitRelayFiles(config, secrets).files["/etc/vpn-relay/backbone.json"]!,
    ) as {
      outbounds: Array<{ tag: string; protocol: string }>;
      routing: { rules: Array<{ inboundTag?: string[]; outboundTag?: string }> };
    };
    const tags = exit.outbounds.map((o) => o.tag);
    const directIdx = tags.indexOf("direct");
    const firstLocalIdx = tags.findIndex((t) => t.startsWith("local-"));
    expect(directIdx).toBeGreaterThanOrEqual(0);
    expect(firstLocalIdx).toBeGreaterThan(directIdx);

    const catchDirect = exit.routing.rules.find(
      (r) =>
        r.inboundTag?.[0] === TIER5_REVERSE_BRIDGE_INBOUND_TAG &&
        r.outboundTag === "direct" &&
        !("port" in r),
    );
    expect(catchDirect).toBeDefined();

    const hy2Forward = exit.routing.rules.find(
      (r) =>
        r.inboundTag?.[0] === TIER5_REVERSE_BRIDGE_INBOUND_TAG &&
        r.outboundTag === "local-hy2",
    );
    expect(hy2Forward).toBeDefined();
  });

  test("tier1-reality outbound has no flow field", async () => {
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
    expect(t1.settings.flow).toBeUndefined();
    const tin = JSON.parse(renderExitRelayFiles(config, secrets).files["/etc/vpn-relay/backbone.json"]!)
      .inbounds.find((i: { tag: string }) => i.tag === "tier1-reality-in");
    expect(tin.settings.clients[0].flow).toBeUndefined();
  });

  test("tier2-xhttp-tls outbound has no mux", async () => {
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
    expect(t2.mux).toBeUndefined();
  });

  test("tier3/tier4 use distinct bridge SOCKS ports and backbone UDP exit listeners", async () => {
    const config = withDefaultRelayConfig({
      name: "lab",
      entryAddresses: { ipv4: ENTRY_IP },
      exitAddresses: { ipv4: EXIT_IP, tlsName: "exit.example.com" },
    });
    const secrets = await generateRelayPairSecrets();
    const entry = JSON.parse(
      renderEntryRelayFiles(config, secrets).files["/etc/vpn-relay/backbone.json"]!,
    );
    const hy2Ob = entry.outbounds.find((o: { tag: string }) => o.tag === "tier3-hy2");
    const tuicOb = entry.outbounds.find((o: { tag: string }) => o.tag === "tier4-tuic");
    expect(hy2Ob.settings.port).toBe(UDP_BRIDGE_HY2_SOCKS_PORT);
    expect(tuicOb.settings.port).toBe(UDP_BRIDGE_TUIC_SOCKS_PORT);
    expect(UDP_BRIDGE_HY2_SOCKS_PORT).not.toBe(UDP_BRIDGE_TUIC_SOCKS_PORT);

    const bridge = JSON.parse(
      renderEntryRelayFiles(config, secrets).files["/etc/vpn-relay/backbone-udp-bridge.json"]!,
    );
    expect(bridge.inbounds.map((i: { listen_port: number }) => i.listen_port).sort()).toEqual(
      [UDP_BRIDGE_HY2_SOCKS_PORT, UDP_BRIDGE_TUIC_SOCKS_PORT].sort(),
    );
    const hy2Out = bridge.outbounds.find((o: { tag: string }) => o.tag === "hy2-out");
    const tuicOut = bridge.outbounds.find((o: { tag: string }) => o.tag === "tuic-out");
    expect(hy2Out.server_port).toBe(BACKBONE_UDP_HY2_LISTEN_PORT);
    expect(tuicOut.server_port).toBe(BACKBONE_UDP_TUIC_LISTEN_PORT);
    expect(hy2Out.server_port).not.toBe(15831);
    expect(tuicOut.tls.insecure).toBe(true);
    expect(tuicOut.tls.server_name).toBe("exit.example.com");

    const udpExit = JSON.parse(
      renderExitRelayFiles(config, secrets).files["/etc/vpn-relay/backbone-udp-exit.json"]!,
    );
    expect(udpExit.inbounds.some((i: { listen_port: number }) => i.listen_port === BACKBONE_UDP_HY2_LISTEN_PORT)).toBe(
      true,
    );
    expect(udpExit.inbounds.some((i: { listen_port: number }) => i.listen_port === BACKBONE_UDP_TUIC_LISTEN_PORT)).toBe(
      true,
    );
  });

  test("tier6 CDN uuid matches between entry outbound and exit xray-cdn client", async () => {
    const config = withDefaultRelayConfig({
      name: "lab",
      entryAddresses: { ipv4: ENTRY_IP },
      exitAddresses: { ipv4: EXIT_IP },
      cdnFallback: {
        enabled: true,
        provider: "custom",
        deliveryDomain: "edge.example.com",
        xrayCdnListenHost: "127.0.0.1",
        xrayCdnListenPort: 20443,
      },
    });
    const secrets = ensureCdnFallbackSecrets(await generateRelayPairSecrets()).secrets;
    const expected = backboneTier6CdnVlessUuid(secrets);
    expect(expected).not.toBe(backboneVlessUuidFromSyncKey(secrets.subscriptionSyncKey));

    const entry = JSON.parse(
      renderEntryRelayFiles(config, secrets).files["/etc/vpn-relay/backbone.json"]!,
    );
    const t6 = entry.outbounds.find((o: { tag: string }) => o.tag === "tier6-cdn");
    expect(t6.settings.id).toBe(expected);

    const cdnJson = renderXrayCdnJson(config.cdnFallback!, secrets, [], { config });
    const cdn = JSON.parse(cdnJson);
    const backboneClient = cdn.inbounds[0].settings.clients.find(
      (c: { email: string }) => c.email === "backbone-tier6@vpn-manager.local",
    );
    expect(backboneClient?.id).toBe(expected);
  });

  test("watchdog routing uses probe-tierN-in and persists active tier in routing fragment", async () => {
    const ladderDoc = parseBackboneLadderDoc(
      JSON.stringify({
        tiers: ["tier5-reverse", "tier3-hy2", "tier1-reality"],
        forwardInboundTags: ["fwd-subs", "fwd-vision"],
      }),
    );
    const rules = buildWatchdogRoutingRules("tier6-cdn", ladderDoc);
    const probe1 = rules.find((r) => r.ruleTag === "probe-tier1") as { inboundTag: string[] };
    expect(probe1.inboundTag).toEqual(["probe-tier1-in"]);
    const active = rules.find((r) => r.ruleTag === "active-backbone") as { inboundTag: string[] };
    expect(active.inboundTag).toEqual(["fwd-subs", "fwd-vision"]);

    const payload = buildWatchdogAdrulesPayload("tier2-xhttp-tls", ladderDoc);
    expect(payload.routing.rules.find((r) => r.ruleTag === "active-probe-route")?.outboundTag).toBe(
      "tier2-xhttp-tls",
    );

    const config = withDefaultRelayConfig({
      name: "lab",
      entryAddresses: { ipv4: ENTRY_IP },
      exitAddresses: { ipv4: EXIT_IP },
    });
    const secrets = await generateRelayPairSecrets();
    const files = renderXrayTieredEntryFiles(
      config,
      secrets,
      buildLegacyRelayRenderContext(config),
      { persistedActiveTier: "tier2-xhttp-tls" },
    );
    expect(files[XRAY_BACKBONE_ACTIVE_ROUTING_PATH]).toContain('"outboundTag": "tier2-xhttp-tls"');
    const entryJson = JSON.parse(files["/etc/vpn-relay/backbone.json"]!);
    expect(entryJson.routing.rules.some((r: { ruleTag?: string }) => r.ruleTag === "active-backbone")).toBe(false);
  });

  test("healthy tier4 on host renders without switching backbone to tier5", async () => {
    const ladder = ["tier5-reverse", "tier4-tuic", "tier3-hy2"] as const;
    const tier = resolvePersistedHealthyActiveTier([...ladder], {
      activeTierFileContent: "tier4-tuic\n",
      stateJson: JSON.stringify({
        active_tier: "tier4-tuic",
        consecutive_active_failures: 0,
        tier_stats: {
          "tier4-tuic": { probe_ok: 10, probe_fail: 0, active_failures: 0.25 },
        },
      }),
    });
    expect(tier).toBe("tier4-tuic");
    expect(resolveRenderedActiveTier([...ladder], { persistedActiveTier: tier })).toBe("tier4-tuic");
    const config = withDefaultRelayConfig({
      name: "lab",
      entryAddresses: { ipv4: ENTRY_IP },
      exitAddresses: { ipv4: EXIT_IP },
    });
    const secrets = await generateRelayPairSecrets();
    const files = renderXrayTieredEntryFiles(
      config,
      secrets,
      buildLegacyRelayRenderContext(config),
      { persistedActiveTier: tier },
    );
    expect(files[XRAY_BACKBONE_ACTIVE_ROUTING_PATH]).toContain('"outboundTag": "tier4-tuic"');
    expect(files["/etc/vpn-relay/backbone.active-tier"]!.trim()).toBe("tier4-tuic");
  });

  test("resolvePersistedHealthyActiveTier drops tier under outage", () => {
    const ladder = ["tier5-reverse", "tier4-tuic"] as const;
    expect(
      resolvePersistedHealthyActiveTier([...ladder], {
        activeTierFileContent: "tier4-tuic",
        stateJson: JSON.stringify({ open_outage_started_at: "2026-01-01T00:00:00Z" }),
      }),
    ).toBeNull();
  });
});