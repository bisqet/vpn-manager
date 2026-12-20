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
    expect(tuic.tls).toEqual({ enabled: true, server_name: "exit.test", insecure: true });

    expect(sb.dns.servers[0]).toEqual({ tag: "local", address: "1.1.1.1" });
    expect(sb.route.rules.filter((r) => r.outbound === "direct")).toHaveLength(1);
    const remoteSets = sb.route.rule_set.filter((r) => r.type === "remote");
    expect(remoteSets.every((r) => r.download_detour === "auto")).toBe(true);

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
      expect(tuicSb.tls).toEqual({ enabled: true, server_name: "sub.example.test", insecure: false });

      const clash = art.clash as { proxies: Record<string, unknown>[] };
      const hy2Clash = clash.proxies.find((p) => p.type === "hysteria2")!;
      const tuicClash = clash.proxies.find((p) => p.type === "tuic")!;
      expect(hy2Clash.sni).toBe("sub.example.test");
      expect(hy2Clash["skip-cert-verify"]).toBe(false);
      expect(tuicClash.sni).toBe("sub.example.test");
      expect(tuicClash["skip-cert-verify"]).toBe(false);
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
});