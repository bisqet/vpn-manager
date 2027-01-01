import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withDefaultRelayConfig } from "./defaults";
import { generateRelayPairSecrets } from "./keys";
import { renderEntryRelayFiles, renderExitRelayFiles } from "./renderRelayBundle";
import { renderRelayBundle } from "./renderRelayBundle";
import { withDefaultRelayConfig as def } from "./defaults";
import {
  backboneWatchdogStep,
  initBackboneWatchdogState,
  pickFirstResponderProbeWinner,
  pickParallelProbeWinner,
  probeCandidatesParallel,
} from "./xrayTieredBackbone/backboneWatchdog";
import {
  buildDefaultBackboneLadder,
  ladderAfterTier2Provision,
  parseBackboneLadderJson,
} from "./xrayTieredBackbone/ladder";
import { defaultSslipDomainForExit, resolveTier2TlsPlan } from "./xrayTieredBackbone/tier2Domain";
import {
  BACKBONE_ACTIVE_PROBE_PORT,
  BACKBONE_API_PORT,
  BACKBONE_TIER_PROBE_BASE_PORT,
  TIER1_REALITY_PORT,
  TIER5_REVERSE_BRIDGE_INBOUND_TAG,
  TIER5_REVERSE_DIAL_OUTBOUND_TAGS,
  TIER5_REVERSE_PORTAL_OUTBOUND_TAG,
  TIER5_REVERSE_WORKER_COUNT,
  WATCHDOG_RETRY_DELAY_SEC,
} from "./xrayTieredBackbone/constants";
import { tier5ReverseTcpSockopt } from "./xrayTieredBackbone/tcpSockopt";
import { PROBE_RULE_MAP, probeableBackboneTiers } from "./xrayTieredBackbone/tiers";
import { usesXrayTieredBackbone } from "./xrayTieredBackbone/transport";
import { ensureCdnFallbackSecrets } from "./cdnFallback/secrets";
import { activeCdnFallback, type CdnFallbackEndpoint } from "./cdnFallback/schema";

const ENTRY_IP = "203.0.113.10";
const EXIT_IP = "198.51.100.20";
const XRAY_BIN = join(import.meta.dir, "../../../../tools/xray/xray");
const HAS_XRAY_BIN = existsSync(XRAY_BIN);

describe("xray tiered backbone", () => {
  test("default ladder promotes tier5-reverse ahead of udp and reality tiers", () => {
    const config = withDefaultRelayConfig({
      name: "lab",
      entryAddresses: { ipv4: ENTRY_IP },
      exitAddresses: { ipv4: EXIT_IP },
    });
    const ladder = buildDefaultBackboneLadder(config);
    expect(ladder[0]).toBe("tier5-reverse");
    expect(ladder.slice(0, 5)).toEqual([
      "tier5-reverse",
      "tier3-hy2",
      "tier2-xhttp-tls",
      "tier1-reality",
      "tier4-tuic",
    ]);
    expect(ladder.indexOf("tier2-xhttp-tls")).toBe(ladder.indexOf("tier3-hy2") + 1);
  });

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
    expect(t2.settings.address).toBe(EXIT_IP);
    expect(t2.streamSettings.tlsSettings.serverName).toBe("198-51-100-20.sslip.io");
    expect(t2.streamSettings.xhttpSettings.extra.xmux).toEqual({
      hKeepAlivePeriod: 20,
      hMaxReusableSecs: 55,
    });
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
    expect(t2.settings.address).toBe(EXIT_IP);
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
    const cdnSecrets = ensureCdnFallbackSecrets(secrets).secrets;
    const entry = JSON.parse(
      renderEntryRelayFiles(withCdn, cdnSecrets).files["/etc/vpn-relay/backbone.json"]!,
    );
    const t6 = entry.outbounds.find((o: { tag: string }) => o.tag === "tier6-cdn");
    expect(t6).toBeDefined();
    expect(t6.settings.address).toBe("edge.example.com");
    expect(t6.streamSettings.tlsSettings.serverName).toBe("edge.example.com");
    expect(t6.streamSettings.xhttpSettings.path).toBe("/assets/v2/feed");
    expect(t6.streamSettings.xhttpSettings.host).toBe("edge.example.com");
    expect(t6.streamSettings.xhttpSettings.extra).toMatchObject({
      uplinkHTTPMethod: "GET",
      uplinkDataPlacement: "header",
      scMaxEachPostBytes: 2048,
      scMinPostsIntervalMs: 30,
    });
  });

  test("tier6 CDN resolves legacy cdnDeliveryDomain when deliveryDomain absent", async () => {
    const config = withDefaultRelayConfig({
      name: "lab",
      entryAddresses: { ipv4: ENTRY_IP },
      exitAddresses: { ipv4: EXIT_IP },
      cdnFallback: {
        enabled: true,
        provider: "custom",
        cdnDeliveryDomain: "cdn.example.com",
      } as CdnFallbackEndpoint & { cdnDeliveryDomain: string },
    });
    expect(activeCdnFallback(config)?.deliveryDomain).toBe("cdn.example.com");
    const secrets = ensureCdnFallbackSecrets(await generateRelayPairSecrets()).secrets;
    const entry = JSON.parse(
      renderEntryRelayFiles(config, secrets).files["/etc/vpn-relay/backbone.json"]!,
    );
    const t6 = entry.outbounds.find((o: { tag: string }) => o.tag === "tier6-cdn");
    expect(t6.settings.address).toBe("cdn.example.com");
    expect(t6.streamSettings.tlsSettings.serverName).toBe("cdn.example.com");
  });

  test("tier6 CDN uses vlessenc client encryption when enabled", async () => {
    const withCdn = withDefaultRelayConfig({
      name: "lab",
      entryAddresses: { ipv4: ENTRY_IP },
      exitAddresses: { ipv4: EXIT_IP },
      cdnFallback: {
        enabled: true,
        provider: "custom",
        deliveryDomain: "cdn.example.com",
        vlessencEnabled: true,
        uplinkHTTPMethod: "POST",
        uplinkDataPlacement: "body",
      },
    });
    const secrets = ensureCdnFallbackSecrets(await generateRelayPairSecrets()).secrets;
    const entry = JSON.parse(
      renderEntryRelayFiles(withCdn, secrets).files["/etc/vpn-relay/backbone.json"]!,
    );
    const t6 = entry.outbounds.find((o: { tag: string }) => o.tag === "tier6-cdn");
    expect(t6.settings.encryption).toContain("mlkem768x25519plus.native");
    expect(t6.streamSettings.xhttpSettings.extra.uplinkHTTPMethod).toBe("POST");
    expect(t6.streamSettings.xhttpSettings.extra.uplinkDataPlacement).toBe("body");
  });

  test("parallel probe winner respects ladder priority not completion order", () => {
    const ladder = buildDefaultBackboneLadder(
      def({
        name: "x",
        entryAddresses: { ipv4: ENTRY_IP },
        exitAddresses: { ipv4: EXIT_IP },
      }),
    );
    const candidates = probeableBackboneTiers(ladder);
    const winner = pickParallelProbeWinner(ladder, candidates, (t) =>
      ["tier1-reality", "tier5-reverse"].includes(t),
    );
    expect(winner).toBe("tier5-reverse");
    const { winner: w2 } = probeCandidatesParallel(ladder, candidates, (t) => t === "tier3-hy2", {
      mode: "priority",
    });
    expect(w2).toBe("tier3-hy2");
  });

  test("first_responder failover picks fastest OK tier; recovery stays priority-ordered", () => {
    const ladder = buildDefaultBackboneLadder(
      def({
        name: "x",
        entryAddresses: { ipv4: ENTRY_IP },
        exitAddresses: { ipv4: EXIT_IP },
      }),
    );
    const completion = [
      "tier4-tuic",
      "tier2-xhttp-tls",
      "tier3-hy2",
    ] as const;
    const probeOk = (t: string) => t === "tier2-xhttp-tls" || t === "tier3-hy2";
    expect(pickFirstResponderProbeWinner([...completion], probeOk)).toBe("tier2-xhttp-tls");
    expect(
      probeCandidatesParallel(ladder, [...completion], probeOk, {
        mode: "first_responder",
        completionOrder: [...completion],
      }).winner,
    ).toBe("tier2-xhttp-tls");
    expect(
      probeCandidatesParallel(ladder, ["tier2-xhttp-tls", "tier3-hy2"], probeOk, {
        mode: "priority",
      }).winner,
    ).toBe("tier3-hy2");
    const st = {
      active: "tier5-reverse" as const,
      consecutiveActiveFailures: 1,
      ticksSinceRecoveryCheck: 0,
    };
    const step = backboneWatchdogStep(
      ladder,
      st,
      (t) => t === "tier2-xhttp-tls",
      { tickSec: 150 },
    );
    expect(step.switchedTo).toBe("tier2-xhttp-tls");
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

    let st = initBackboneWatchdogState(ladder, (t) => t === "tier5-reverse");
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
    expect(py).toContain('WATCHDOG_RETRY_DELAY_S", "1"');
    expect(py).toContain("PROBE_RULE_MAP");
    expect(py).toContain("DEFAULT_LADDER_DOC");
    expect(py).toContain("write_active_tier");
    expect(py).toContain("def verify_live_rules(expected_active: str, doc: dict[str, Any])");
    expect(py).toContain("probe_candidates_parallel");
    expect(py).toContain("first_responder=True");
    expect(py).toContain("import stability as stab");
    expect(renderEntryRelayFiles(config, secrets).files["/usr/local/lib/vpn-backbone/stability.py"]).toContain(
      "rank_direct_tiers",
    );
    expect(py).toContain("connectivitycheck.gstatic.com/generate_204");
    expect(py).toContain("retry-after-rc56");
    expect(py).toContain("SECONDARY_PROBE_URL");
  });

  test("active-check secondary retry delay is 1s", () => {
    expect(WATCHDOG_RETRY_DELAY_SEC).toBe(1);
    expect(tier5ReverseTcpSockopt()).toEqual({
      tcpKeepAliveIdle: 2,
      tcpKeepAliveInterval: 1,
      tcpUserTimeout: 3000,
      tcpNoDelay: true,
    });
  });

  test("PROBE_RULE_MAP is fixed regardless of ladder order", () => {
    expect(PROBE_RULE_MAP["probe-tier5"]).toBe("tier5-reverse");
    expect(PROBE_RULE_MAP["probe-tier1"]).toBe("tier1-reality");
  });

  test("tier5 reverse wiring: exit dials entry acceptor; probes match watchdog defaults", async () => {
    const config = withDefaultRelayConfig({
      name: "lab",
      entryAddresses: { ipv4: ENTRY_IP },
      exitAddresses: { ipv4: EXIT_IP },
    });
    const secrets = await generateRelayPairSecrets();
    const entry = JSON.parse(
      renderEntryRelayFiles(config, secrets).files["/etc/vpn-relay/backbone.json"]!,
    ) as {
      inbounds: Array<{ tag: string; port: number; protocol: string }>;
      outbounds: Array<{ tag: string; protocol: string; settings?: { address?: string; port?: number } }>;
    };
    const exit = JSON.parse(
      renderExitRelayFiles(config, secrets).files["/etc/vpn-relay/backbone.json"]!,
    ) as { outbounds: Array<{ tag: string; settings: { address: string; port: number } }> };
    const acceptIn = entry.inbounds.find((i) => i.tag === "tier5-reverse-accept-in");
    expect(acceptIn?.port).toBe(TIER1_REALITY_PORT);
    const portalIn = entry.inbounds.find((i) => i.tag === "tier5-portal-in");
    expect(portalIn?.port).toBe(BACKBONE_API_PORT + 2);
    expect(portalIn?.protocol).toBe("tunnel");
    const activeProbe = entry.inbounds.find((i) => i.tag === "active-probe-in");
    expect(activeProbe?.port).toBe(BACKBONE_ACTIVE_PROBE_PORT);
    const tier5Probe = entry.inbounds.find((i) => i.tag === "probe-tier5-in");
    expect(tier5Probe?.port).toBe(BACKBONE_TIER_PROBE_BASE_PORT + 4);
    for (const tag of TIER5_REVERSE_DIAL_OUTBOUND_TAGS) {
      const dial = exit.outbounds.find((o) => o.tag === tag);
      expect(dial?.settings.address).toBe(ENTRY_IP);
      expect(dial?.settings.port).toBe(TIER1_REALITY_PORT);
    }
    const py = renderEntryRelayFiles(config, secrets).files["/usr/local/lib/vpn-backbone/watchdog.py"]!;
    expect(py).toContain('"BACKBONE_ACTIVE_PROBE_PORT", "18081"');
    expect(py).toContain('"BACKBONE_TIER_PROBE_BASE", "18082"');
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
    expect(entry.reverse).toBeUndefined();
    expect(
      entry.outbounds.some(
        (o: { tag: string; protocol?: string }) =>
          o.tag === TIER5_REVERSE_PORTAL_OUTBOUND_TAG && o.protocol === "freedom",
      ),
    ).toBe(false);
    const portalIn = entry.inbounds.find((i: { tag: string }) => i.tag === "tier5-portal-in");
    expect(portalIn.protocol).toBe("tunnel");
    const acceptIn = entry.inbounds.find((i: { tag: string }) => i.tag === "tier5-reverse-accept-in");
    expect(
      (acceptIn.settings as { clients: Array<{ reverse: { tag: string } }> }).clients[0]?.reverse?.tag,
    ).toBe(TIER5_REVERSE_PORTAL_OUTBOUND_TAG);
    const activeRules = JSON.parse(
      renderEntryRelayFiles(config, secrets).files["/etc/vpn-relay/backbone-active-routing.json"]!,
    ) as { routing: { rules: Array<{ ruleTag?: string; outboundTag?: string }> } };
    const activeRule = activeRules.routing.rules.find((r) => r.ruleTag === "active-backbone");
    expect(activeRule?.outboundTag).toBe(TIER5_REVERSE_PORTAL_OUTBOUND_TAG);
    const portalRoute = entry.routing.rules.find(
      (r: { ruleTag?: string }) => r.ruleTag === "tier5-portal-route",
    ) as { outboundTag: string };
    expect(portalRoute.outboundTag).toBe(TIER5_REVERSE_PORTAL_OUTBOUND_TAG);
    const rules = entry.routing.rules.map((r: { ruleTag?: string }) => r.ruleTag).filter(Boolean);
    expect(rules).toContain("probe-tier1");
    expect(rules).not.toContain("active-backbone");
    const probeIn = entry.inbounds.find((i: { tag: string }) => i.tag === "probe-tier1-in");
    expect(probeIn.protocol).toBe("socks");
    const bridge = JSON.parse(
      renderEntryRelayFiles(config, secrets).files["/etc/vpn-relay/backbone-udp-bridge.json"]!,
    );
    const tuic = bridge.outbounds.find((o: { tag: string }) => o.tag === "tuic-out");
    expect(tuic.heartbeat).toBe("10s");
    expect(tuic.zero_rtt_handshake).toBe(true);
  });

  test("docker e2e can opt into tiered backbone when ports are allocated", () => {
    const prev = process.env.RELAY_E2E_XRAY_TIERED_BACKBONE;
    process.env.RELAY_E2E_XRAY_TIERED_BACKBONE = "1";
    try {
      const config = withDefaultRelayConfig({
        name: "e2e",
        entryAddresses: { ipv4: ENTRY_IP },
        exitAddresses: { ipv4: EXIT_IP },
        relayE2eDockerMode: true,
        allocatedPorts: {
          backboneLinkKey: "bb-e2e",
          shareBackbone: true,
          entry: { hy2: { port: 30_001, protocol: "udp", bindScope: "public", purpose: "hy2" } },
          exit: { hy2: { port: 30_001, protocol: "udp", bindScope: "public", purpose: "hy2" } },
        },
      });
      expect(usesXrayTieredBackbone(config)).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.RELAY_E2E_XRAY_TIERED_BACKBONE;
      else process.env.RELAY_E2E_XRAY_TIERED_BACKBONE = prev;
    }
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
    expect(bundle.files["/etc/systemd/system/vpn-backbone-xray-exit.service"]).toContain("xray run");
    expect(renderExitRelayFiles(config, secrets).files["/etc/systemd/system/vpn-backbone-xray-exit.service"]).toBeDefined();
    const ladder = parseBackboneLadderJson(bundle.files["/etc/vpn-relay/backbone-ladder.json"]!);
    expect(ladder[0]).toBe("tier5-reverse");
    expect(bundle.files["/etc/vpn-relay/backbone.active-tier"]!.trim()).toBe("tier5-reverse");
    const exit = JSON.parse(bundle.files["/etc/vpn-relay/backbone.json"]!);
    const dialTags = exit.outbounds
      .filter((o: { tag: string }) => o.tag.startsWith("tier5-reverse-dial-"))
      .map((o: { tag: string }) => o.tag)
      .sort();
    expect(dialTags).toEqual([...TIER5_REVERSE_DIAL_OUTBOUND_TAGS].sort());
    expect(dialTags).toHaveLength(TIER5_REVERSE_WORKER_COUNT);
    for (const tag of dialTags) {
      const dial = exit.outbounds.find((o: { tag: string }) => o.tag === tag);
      expect(dial.streamSettings.sockopt).toEqual(tier5ReverseTcpSockopt());
    }
    expect(exit.reverse).toBeUndefined();
    for (const tag of dialTags) {
      const dial = exit.outbounds.find((o: { tag: string }) => o.tag === tag) as {
        settings: { reverse: { tag: string }; vnext?: unknown };
      };
      expect(dial.settings.reverse.tag).toBe(TIER5_REVERSE_BRIDGE_INBOUND_TAG);
      expect(dial.settings.vnext).toBeUndefined();
    }
    expect(exit.routing.balancers[0].selector).toEqual(expect.arrayContaining(TIER5_REVERSE_DIAL_OUTBOUND_TAGS));
    const bridgeRule = exit.routing.rules.find(
      (r: { inboundTag?: string[] }) => r.inboundTag?.[0] === TIER5_REVERSE_BRIDGE_INBOUND_TAG,
    );
    expect(bridgeRule).toBeDefined();
  });

  test("entry hy2/tuic tiers dial local sing-box SOCKS bridge only", async () => {
    const config = withDefaultRelayConfig({
      name: "lab",
      entryAddresses: { ipv4: ENTRY_IP },
      exitAddresses: { ipv4: EXIT_IP },
    });
    const secrets = await generateRelayPairSecrets();
    const entry = JSON.parse(
      renderEntryRelayFiles(config, secrets).files["/etc/vpn-relay/backbone.json"]!,
    ) as { outbounds: Array<{ tag: string; protocol: string }> };
    const protocols = new Set(entry.outbounds.map((o) => o.protocol));
    expect(protocols.has("hysteria2")).toBe(false);
    expect(protocols.has("tuic")).toBe(false);
    for (const tag of ["tier3-hy2", "tier4-tuic"] as const) {
      const ob = entry.outbounds.find((o) => o.tag === tag);
      expect(ob?.protocol).toBe("socks");
    }
    expect(
      entry.outbounds.some((o) => o.tag === "hy2-dial" || o.tag === "tuic-dial"),
    ).toBe(false);
  });

  test.skipIf(!HAS_XRAY_BIN)("backbone entry with tier6 CDN passes xray run -test", async () => {
    const withCdn = withDefaultRelayConfig({
      name: "lab",
      entryAddresses: { ipv4: ENTRY_IP },
      exitAddresses: { ipv4: EXIT_IP },
      cdnFallback: {
        enabled: true,
        provider: "custom",
        deliveryDomain: "cdn.example.com",
        vlessencEnabled: true,
      },
    });
    const baseSecrets = await generateRelayPairSecrets();
    const secrets = {
      ...ensureCdnFallbackSecrets(baseSecrets).secrets,
      // Xray 26.x accepts mlkem768x25519plus.native.0rtt.* client keys (same shape as exit sidecar).
      cdnVlessencClientEncryption: baseSecrets.exitXrayVlessencEncryption,
    };
    const entryJson = renderEntryRelayFiles(withCdn, secrets).files["/etc/vpn-relay/backbone.json"]!;
    const dir = mkdtempSync(join(tmpdir(), "vpn-backbone-xray-cdn-"));
    const entryPath = join(dir, "entry.json");
    writeFileSync(entryPath, entryJson);
    const r = spawnSync(XRAY_BIN, ["run", "-test", "-c", entryPath], { encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(`${r.stderr}${r.stdout}`).not.toContain("vnext");
  });

  test.skipIf(!HAS_XRAY_BIN)("backbone entry config passes xray run -test (full config)", async () => {
    const xrayBin = XRAY_BIN;
    const config = withDefaultRelayConfig({
      name: "lab",
      entryAddresses: { ipv4: ENTRY_IP },
      exitAddresses: { ipv4: EXIT_IP },
    });
    const secrets = await generateRelayPairSecrets();
    const entryJson = renderEntryRelayFiles(config, secrets).files["/etc/vpn-relay/backbone.json"]!;
    const entry = JSON.parse(entryJson) as {
      reverse?: unknown;
      outbounds: Array<{ tag: string }>;
    };
    expect(entry.reverse).toBeUndefined();
    expect(
      entry.outbounds.some(
        (o: { tag: string; protocol?: string }) =>
          o.tag === TIER5_REVERSE_PORTAL_OUTBOUND_TAG && o.protocol === "freedom",
      ),
    ).toBe(false);
    const acceptInbound = entry.inbounds.find(
      (i: { tag: string }) => i.tag === "tier5-reverse-accept-in",
    ) as { settings: { clients: Array<{ reverse: { tag: string } }> } };
    expect(acceptInbound.settings.clients[0]?.reverse?.tag).toBe(TIER5_REVERSE_PORTAL_OUTBOUND_TAG);
    const dir = mkdtempSync(join(tmpdir(), "vpn-backbone-xray-entry-"));
    const entryPath = join(dir, "entry.json");
    writeFileSync(entryPath, entryJson);
    const r = spawnSync(xrayBin, ["run", "-test", "-c", entryPath], { encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(`${r.stderr}${r.stdout}`).not.toContain("legacy reverse");
    expect(`${r.stderr}${r.stdout}`).not.toContain("hysteria2");
  });

  test.skipIf(!HAS_XRAY_BIN)("backbone exit config passes xray run -test without legacy reverse", async () => {
    const xrayBin = XRAY_BIN;
    const config = withDefaultRelayConfig({
      name: "lab",
      entryAddresses: { ipv4: ENTRY_IP },
      exitAddresses: { ipv4: EXIT_IP },
    });
    const secrets = await generateRelayPairSecrets();
    const exitDoc = JSON.parse(
      renderExitRelayFiles(config, secrets).files["/etc/vpn-relay/backbone.json"]!,
    ) as { reverse?: unknown };
    expect(exitDoc.reverse).toBeUndefined();

    const dir = mkdtempSync(join(tmpdir(), "vpn-backbone-xray-"));
    const exitPath = join(dir, "exit.json");
    writeFileSync(exitPath, renderExitRelayFiles(config, secrets).files["/etc/vpn-relay/backbone.json"]!);
    const r = spawnSync(xrayBin, ["run", "-test", "-c", exitPath], { encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(`${r.stderr}${r.stdout}`).not.toContain("legacy reverse");
  });
});