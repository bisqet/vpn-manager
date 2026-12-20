import { describe, expect, test } from "bun:test";
import { withDefaultRelayConfig } from "./defaults";
import { generateRelayPairSecrets } from "./keys";
import { buildRelaySubscriberArtifacts } from "./relayExitSubscriptionBuild";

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
});