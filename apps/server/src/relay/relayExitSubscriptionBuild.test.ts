import { describe, expect, test } from "bun:test";
import { withDefaultRelayConfig } from "./defaults";
import { generateRelayPairSecrets } from "./keys";
import { buildRelaySubscriberArtifacts } from "./relayExitSubscriptionBuild";
import { clashConfigLooksLegacy } from "./relayProfileNames";
import { renderExitSidecarAuthFiles } from "./relaySidecarAuth";
import { enrichRelaySubscriberArtifacts } from "./relaySubscriberRealityEnrich";

describe("relayExitSubscriptionBuild", () => {
  test("builds auto-failover singbox urltest and xray balancer", async () => {
    const config = withDefaultRelayConfig({
      name: "t",
      entryAddresses: { ipv4: "203.0.113.1" },
      exitAddresses: { ipv4: "203.0.113.2", tlsName: "exit.test" },
    });
    const secrets = await generateRelayPairSecrets();
    const art = buildRelaySubscriberArtifacts(config, secrets, {
      displayName: "De-frankfurt-ALICE",
      token: "a".repeat(32),
    });
    expect(art.xray.routing).toBeDefined();
    expect(JSON.stringify(art.singbox)).toContain("urltest");
    expect(art.bundle["sub.txt"].length).toBeGreaterThan(10);
    expect(art.linksB64Lines.length).toBeGreaterThan(10);

    const sb = JSON.parse(art.bundle["singbox.json"]) as {
      dns: { servers: Record<string, unknown>[] };
      outbounds: Record<string, unknown>[];
      route: { rules: Record<string, unknown>[]; rule_set: Record<string, unknown>[] };
    };
    const hy2 = sb.outbounds.find((o) => o.tag === "hy2") as Record<string, unknown>;
    const tuic = sb.outbounds.find((o) => o.tag === "tuic") as Record<string, unknown>;
    expect(hy2.type).toBe("hysteria2");
    expect(hy2.password).toBe(`${"a".repeat(32)}:${"a".repeat(32)}`);
    expect(hy2.obfs).toEqual({ type: "salamander", password: secrets.hy2ObfsPassword });
    expect(hy2.tls).toEqual({ enabled: true, server_name: "relay", insecure: true });

    expect(tuic.type).toBe("tuic");
    expect(typeof tuic.uuid).toBe("string");
    expect(tuic.password).toBe("a".repeat(32));
    expect(tuic.congestion_control).toBe("bbr");
    expect(tuic.tls).toEqual({ enabled: true, server_name: "exit.test", insecure: true, alpn: ["h3"] });

    expect(sb.dns.servers[0]).toEqual({ tag: "local", address: "1.1.1.1" });
    expect(sb.route.rules.filter((r) => r.outbound === "direct")).toHaveLength(1);
    const remoteSets = sb.route.rule_set.filter((r) => r.type === "remote");
    expect(remoteSets.every((r) => r.download_detour === "select")).toBe(true);

    const decodedLinks = Buffer.from(art.bundle["sub.txt"], "base64").toString("utf8");
    expect(decodedLinks).toContain("hysteria2://");
    expect(decodedLinks).toContain("insecure=1");
    expect(decodedLinks).toContain("tuic://");
    expect(decodedLinks).toContain("allow_insecure=1");

    const auto = sb.outbounds.find((o) => o.tag === "auto");
    expect(auto?.type).toBe("urltest");
    expect(auto?.interval).toBe("3m");
    expect(auto?.tolerance).toBe(150);
    expect(auto?.interrupt_exist_connections).toBe(false);
  });

  test("verified sidecarTls removes insecure flags across sub.txt, clash.yaml, singbox.json, and exit sidecars", async () => {
    const config = withDefaultRelayConfig({
      name: "t",
      entryAddresses: { ipv4: "203.0.113.1" },
      exitAddresses: { ipv4: "203.0.113.2", tlsName: "exit.test" },
      sidecarTls: {
        verified: true,
        domain: "sub.example.test",
        certPath: "/etc/vpn-relay/certs/sub.example.test/fullchain.pem",
        keyPath: "/etc/vpn-relay/certs/sub.example.test/privkey.pem",
      },
    });
    const secrets = await generateRelayPairSecrets();
    secrets.panelRealityByTag = {
      "relay-vision": { publicKeyB64: "PUBKEY", privateKeyB64: "PRIV", shortIds: ["ab12"] },
    } as typeof secrets.panelRealityByTag;

    const input = { displayName: "alice", token: "b".repeat(32) };
    const built = buildRelaySubscriberArtifacts(config, secrets, input);
    const enriched = enrichRelaySubscriberArtifacts(config, secrets, input, built);

    for (const art of [built, enriched]) {
      const decodedLinks = Buffer.from(art.bundle["sub.txt"], "base64").toString("utf8");
      const hy2Line = decodedLinks.split("\n").find((l) => l.startsWith("hysteria2://"))!;
      const tuicLine = decodedLinks.split("\n").find((l) => l.startsWith("tuic://"))!;
      expect(hy2Line).toContain("sni=sub.example.test");
      expect(hy2Line).not.toContain("insecure=1");
      expect(tuicLine).toContain("sni=sub.example.test");
      expect(tuicLine).not.toContain("allow_insecure=1");

      const sb = JSON.parse(art.bundle["singbox.json"]) as { outbounds: Record<string, unknown>[] };
      const hy2Sb = sb.outbounds.find((o) => o.tag === "hy2") as Record<string, unknown>;
      const tuicSb = sb.outbounds.find((o) => o.tag === "tuic") as Record<string, unknown>;
      expect(hy2Sb.tls).toEqual({ enabled: true, server_name: "sub.example.test", insecure: false });
      expect(tuicSb.tls).toEqual({ enabled: true, server_name: "sub.example.test", insecure: false, alpn: ["h3"] });

      const clash = art.clash as { proxies: Record<string, unknown>[] };
      const hy2Clash = clash.proxies.find((p) => p.type === "hysteria2")!;
      const tuicClash = clash.proxies.find((p) => p.type === "tuic")!;
      expect(hy2Clash.sni).toBe("sub.example.test");
      expect(hy2Clash["skip-cert-verify"]).toBe(false);
      expect(tuicClash.sni).toBe("sub.example.test");
      expect(tuicClash["skip-cert-verify"]).toBe(false);
      expect(tuicClash.alpn).toEqual(["h3"]);
      expect(clashConfigLooksLegacy(JSON.stringify(clash), false)).toBe(false);
      expect(clashConfigLooksLegacy(JSON.stringify(clash), true)).toBe(true);
    }

    const sidecars = renderExitSidecarAuthFiles({
      config,
      secrets,
      subscribers: [{ token: input.token, disabled: false }],
    });
    expect(sidecars["/opt/vpn-manager/test-hy2/config.yaml"]).toContain(
      "cert: /etc/vpn-relay/certs/sub.example.test/fullchain.pem",
    );
    expect(sidecars["/opt/vpn-manager/test-hy2/config.yaml"]).toContain(
      "key: /etc/vpn-relay/certs/sub.example.test/privkey.pem",
    );
    expect(sidecars["/opt/vpn-manager/test-hy2-b/config.yaml"]).toContain(
      "cert: /etc/vpn-relay/certs/sub.example.test/fullchain.pem",
    );
    const tuicCfg = JSON.parse(sidecars["/opt/vpn-manager/test-tuic/config.json"]!) as {
      inbounds: { tls: { server_name: string; certificate_path: string; key_path: string } }[];
    };
    expect(tuicCfg.inbounds[0]!.tls.server_name).toBe("sub.example.test");
    expect(tuicCfg.inbounds[0]!.tls.certificate_path).toBe("/etc/vpn-relay/certs/sub.example.test/fullchain.pem");
    expect(tuicCfg.inbounds[0]!.tls.key_path).toBe("/etc/vpn-relay/certs/sub.example.test/privkey.pem");
  });

  test("sidecarTls verified without domain stays in self-signed insecure mode", async () => {
    const config = withDefaultRelayConfig({
      name: "t",
      entryAddresses: { ipv4: "203.0.113.1" },
      exitAddresses: { ipv4: "203.0.113.2", tlsName: "exit.test" },
      sidecarTls: { verified: true },
    });
    const secrets = await generateRelayPairSecrets();
    const art = buildRelaySubscriberArtifacts(config, secrets, { displayName: "alice", token: "c".repeat(32) });
    const decodedLinks = Buffer.from(art.bundle["sub.txt"], "base64").toString("utf8");
    expect(decodedLinks).toContain("insecure=1");
    expect(decodedLinks).toContain("allow_insecure=1");
  });

  test("full 9 RU-relay profiles with verified sidecarTls, select+auto groups, weighted leastLoad, and no old/yahoo names", async () => {
    const config = withDefaultRelayConfig({
      name: "t",
      entryAddresses: { ipv4: "203.0.113.1" },
      exitAddresses: { ipv4: "203.0.113.2", tlsName: "exit.test" },
      profileNamePrefix: "De-frankfurt",
      sidecarTls: {
        verified: true,
        domain: "sub.example.test",
        certPath: "/etc/vpn-relay/certs/sub.example.test/fullchain.pem",
        keyPath: "/etc/vpn-relay/certs/sub.example.test/privkey.pem",
        entryCertPath: "/etc/letsencrypt/live/sub.example.test/fullchain.pem",
        entryKeyPath: "/etc/letsencrypt/live/sub.example.test/privkey.pem",
      },
    });
    const secrets = await generateRelayPairSecrets();
    const input = { displayName: "alice", token: "d".repeat(32) };
    const enriched = enrichRelaySubscriberArtifacts(
      config,
      secrets,
      input,
      buildRelaySubscriberArtifacts(config, secrets, input),
    );

    const decodedLinks = Buffer.from(enriched.bundle["sub.txt"], "base64")
      .toString("utf8")
      .split("\n")
      .filter(Boolean);
    expect(decodedLinks).toHaveLength(8);
    const fragments = decodedLinks.map((l) => decodeURIComponent(l.slice(l.indexOf("#") + 1)));
    expect(fragments).toEqual([
      "De-frankfurt Hysteria2 Backup",
      "De-frankfurt VLESS XHTTP H3",
      "De-frankfurt Hysteria2",
      "De-frankfurt TUIC",
      "De-frankfurt VLESS XHTTP Selfsteal",
      "De-frankfurt VLESS XHTTP REALITY",
      "De-frankfurt VLESS Vision",
      "De-frankfurt VLESS TCP REALITY",
    ]);
    // No insecure flags and no old/yahoo in any profile name
    expect(decodedLinks.some((l) => l.includes("insecure=1") || l.includes("allow_insecure=1") || l.includes("allowInsecure=1"))).toBe(false);
    expect(fragments.some((f) => /old|yahoo/i.test(f))).toBe(false);

    // Sing-box has 6 compatible outbounds (no xhttp) + select + auto
    const sb = JSON.parse(enriched.bundle["singbox.json"]) as {
      outbounds: { tag: string; type: string; outbounds?: string[]; transport?: { type?: string } }[];
      route: { final: string };
    };
    expect(sb.route.final).toBe("select");
    expect(sb.outbounds.some((o) => o.transport?.type === "xhttp")).toBe(false);
    const sbSelect = sb.outbounds.find((o) => o.tag === "select");
    const sbAuto = sb.outbounds.find((o) => o.tag === "auto");
    expect(sbSelect?.type).toBe("selector");
    expect(sbAuto?.type).toBe("urltest");
    expect(sbAuto?.outbounds).toEqual(["hy2-b", "hy2", "tuic", "vision", "tcp-reality"]);
    expect(sbSelect?.outbounds).toEqual(["auto", "hy2-b", "hy2", "tuic", "vision", "tcp-reality"]);

    // Clash has 6 compatible proxies + select + auto, all verified TLS
    const clash = enriched.clash as {
      proxies: { name: string; type: string; "skip-cert-verify"?: boolean }[];
      "proxy-groups": { name: string; type: string; proxies: string[] }[];
    };
    expect(clash.proxies).toHaveLength(5);
    expect(clash["proxy-groups"].map((g) => g.name)).toEqual(["select", "auto"]);
    expect(clash.proxies.filter((p) => p.type === "hysteria2" || p.type === "tuic").every((p) => p["skip-cert-verify"] === false)).toBe(true);

    const xr = enriched.xray as {
      outbounds: { tag: string }[];
      routing: { balancers: { tag: string; strategy: { type: string }; fallbackTag: string }[] };
    };
    const balancer = xr.routing.balancers[0]!;
    expect(balancer.strategy.type).toBe("leastLoad");
    expect(balancer.fallbackTag).toBe("hy2-b");
    expect(decodedLinks.some((l) => l.includes(":24443"))).toBe(false);
    expect(xr.outbounds.map((o) => o.tag)).toContain("xhttp-h3");
    expect(xr.outbounds.map((o) => o.tag)).toContain("xhttp-selfsteal");
    expect(xr.outbounds.map((o) => o.tag)).toContain("xhttp-reality");
    expect(xr.outbounds.map((o) => o.tag)).toContain("tcp-reality");

    // Exit sidecars include test-xray-exit with all 4 inbounds
    const sidecars = renderExitSidecarAuthFiles({
      config,
      secrets,
      subscribers: [{ token: input.token, disabled: false }],
    });
    const xrayCfgRaw = sidecars["/opt/vpn-manager/test-xray-exit/config.json"];
    expect(xrayCfgRaw).toBeDefined();
    const xrayCfg = JSON.parse(xrayCfgRaw!) as { inbounds: { tag: string; port: number }[] };
    expect(xrayCfg.inbounds.map((i) => [i.tag, i.port])).toEqual([
      ["xhttp-h3-in", 17443],
      ["xhttp-selfsteal-in", 8443],
      ["xhttp-reality-in", 2053],
    ]);
    const visionCfg = JSON.parse(sidecars["/opt/vpn-manager/test-vless-vision/config.json"]!) as { inbounds: { tag: string; listen_port: number }[] };
    expect(visionCfg.inbounds.map((i) => [i.tag, i.listen_port])).toEqual([
      ["vless-vision-in", 9443],
      ["tcp-reality-in", 51468],
    ]);
  });

  test("hiddify.json includes cdnFallback XHTTP outbound while singbox.json omits it", async () => {
    const config = withDefaultRelayConfig({
      name: "t",
      entryAddresses: { ipv4: "203.0.113.1" },
      exitAddresses: { ipv4: "203.0.113.2", tlsName: "exit.test" },
      cdnFallback: {
        enabled: true,
        deliveryDomain: "cdn.example.test",
        xhttpPath: "/assets/v2/feed",
        vlessencEnabled: true,
        uplinkHTTPMethod: "GET",
        uplinkDataPlacement: "header",
        scMaxEachPostBytes: 2048,
        scMinPostsIntervalMs: 30,
        originLocalPort: 20444,
        serviceName: "xray-cdn-test",
        quotaGuardEnabled: false,
        quotaLimitGb: 1000,
        hcDelayEnabled: false,
        healthcheckDelayMs: 500,
        skipXrayService: false,
        skipNginxOrigin: true,
      },
    });
    const secrets = {
      ...(await generateRelayPairSecrets()),
      cdnEdgeTokenHex: "0123456789abcdef0123456789abcdef",
      cdnVlessencServerDecryption: "mlkem768x25519plus.native.600s.TESTDEC",
      cdnVlessencClientEncryption: "mlkem768x25519plus.native.0rtt.TESTENC",
    };
    const input = { displayName: "alice", token: "e".repeat(32) };
    const enriched = enrichRelaySubscriberArtifacts(
      config,
      secrets,
      input,
      buildRelaySubscriberArtifacts(config, secrets, input),
    );
    const sb = JSON.parse(enriched.bundle["singbox.json"]) as { outbounds: { tag: string; transport?: { type?: string } }[] };
    const hd = JSON.parse(enriched.bundle["hiddify.json"]!) as { outbounds: { tag: string; encryption?: string; transport?: { type?: string; mode?: string; path?: string }; outbounds?: string[] }[] };
    const wb = "whitelist bypass";
    expect(sb.outbounds.some((o) => o.tag === wb || o.tag === "cdn")).toBe(false);
    const cdnOb = hd.outbounds.find((o) => o.tag === wb);
    expect(cdnOb).toBeDefined();
    expect(cdnOb?.encryption).toBe("mlkem768x25519plus.native.0rtt.TESTENC");
    expect(cdnOb?.transport?.type).toBe("xhttp");
    expect(cdnOb?.transport?.mode).toBe("packet-up");
    expect(cdnOb?.transport?.path).toBe("/assets/v2/feed");
    expect(hd.outbounds.find((o) => o.tag === "select")?.outbounds).toContain(wb);
    expect(hd.outbounds.find((o) => o.tag === "auto")?.outbounds).toContain(wb);
    const subTxt = Buffer.from(enriched.bundle["sub.txt"]!, "base64").toString("utf8");
    expect(subTxt).toContain("%20whitelist%20bypass");
    expect(subTxt).not.toMatch(/#[^\n]*cdn/i);
  });

  test("profileKindFilter limits generated share links", async () => {
    const config = withDefaultRelayConfig({
      name: "t",
      entryAddresses: { ipv4: "203.0.113.1" },
      exitAddresses: { ipv4: "203.0.113.2", tlsName: "exit.test" },
    });
    const secrets = await generateRelayPairSecrets();
    const art = buildRelaySubscriberArtifacts(config, secrets, {
      displayName: "alice",
      token: "b".repeat(32),
      profileKindFilter: new Set(["tuic"]),
    });
    const plain = Buffer.from(art.linksB64Lines, "base64").toString("utf8");
    expect(plain).toContain("tuic://");
    expect(plain).not.toContain("hysteria2://");
    expect(plain).not.toContain("vless://");
  });
});
