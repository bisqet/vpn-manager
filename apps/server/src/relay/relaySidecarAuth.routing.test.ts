import { describe, expect, test } from "bun:test";
import { withDefaultRelayConfig } from "./defaults";
import { generateRelayPairSecrets } from "./keys";
import {
  renderExitXraySidecarConfig,
  renderHy2ServerYaml,
  renderTuicSingboxConfig,
} from "./relaySidecarAuth";

describe("relaySidecarAuth exit routing", () => {
  const exitRouting = {
    defaultAction: "direct" as const,
    rules: [
      { matchKind: "domain" as const, matchValue: ".exit.test", action: "direct" as const },
      { matchKind: "cidr" as const, matchValue: "192.0.2.0/24", action: "block" as const },
    ],
  };

  test("exit Xray keeps api rule first and adds compiled rules", async () => {
    const config = withDefaultRelayConfig({
      name: "t",
      entryAddresses: { ipv4: "203.0.113.1" },
      exitAddresses: { ipv4: "203.0.113.2", tlsName: "exit.test" },
    });
    const secrets = await generateRelayPairSecrets();
    secrets.panelRealityByTag = {
      "relay-selfsteal": {
        privateKeyB64: "a".repeat(43),
        publicKeyB64: "b".repeat(43),
        shortIds: ["abcd"],
      },
      "relay-xhttp-reality": {
        privateKeyB64: "c".repeat(43),
        publicKeyB64: "d".repeat(43),
        shortIds: ["ef01"],
      },
      "relay-tcp-reality": {
        privateKeyB64: "e".repeat(43),
        publicKeyB64: "f".repeat(43),
        shortIds: ["1234"],
      },
    };
    secrets.exitXrayVlessencDecryption = "none";
    secrets.exitXrayVlessencEncryption = "none";
    const raw = renderExitXraySidecarConfig({
      config,
      secrets,
      certPath: "/tmp/cert.crt",
      keyPath: "/tmp/key.key",
      tlsName: "exit.test",
      subscribers: [{ token: "a".repeat(32), disabled: false }],
      lockSeed: "seed",
      exitRouting,
    });
    const doc = JSON.parse(raw) as {
      routing: { rules: { inboundTag?: string[]; outboundTag?: string; domain?: string[] }[] };
      inbounds: { sniffing?: { routeOnly?: boolean } }[];
    };
    expect(doc.routing.rules[0]).toEqual({
      type: "field",
      inboundTag: ["api"],
      outboundTag: "api",
    });
    expect(
      doc.routing.rules.some(
        (r) => Array.isArray(r.domain) && r.domain.includes("domain:.exit.test"),
      ),
    ).toBe(true);
    expect(doc.inbounds[0]?.sniffing?.routeOnly).toBe(true);
  });

  test("exit sing-box TUIC injects sniff and domain_suffix routes", () => {
    const json = renderTuicSingboxConfig({
      listenPort: 15831,
      tlsName: "exit.test",
      certPath: "/tmp/cert.crt",
      keyPath: "/tmp/key.key",
      subscribers: [{ token: "b".repeat(32), disabled: false }],
      exitRouting: {
        defaultAction: "block",
        rules: [{ matchKind: "domain", matchValue: ".deny.test", action: "block" }],
      },
    });
    const doc = JSON.parse(json) as { route: { rules: Record<string, unknown>[] } };
    expect(doc.route.rules[0]).toEqual({ action: "sniff" });
    expect(doc.route.rules.some((r) => r.action === "reject")).toBe(true);
  });

  test("exit Hysteria2 prepends acl.inline routing lines", () => {
    const yaml = renderHy2ServerYaml({
      listenPort: 443,
      obfsPassword: "obfs",
      subscribers: [{ token: "c".repeat(32), disabled: false }],
      ruSocksPort: 10881,
      exitRouting,
    });
    expect(yaml).toContain("direct(suffix:.exit.test)");
    expect(yaml).toContain("reject(192.0.2.0/24)");
    expect(yaml.indexOf("direct(suffix:.exit.test)")).toBeLessThan(yaml.indexOf("ruexit(suffix:ru)"));
  });
});