import { describe, expect, test } from "bun:test";
import { withDefaultRelayConfig } from "./defaults";
import { generateRelayPairSecrets } from "./keys";
import { provisionRelayExitLocalPanel } from "./relayE2eLocalPanel";

describe("relayE2eLocalPanel", () => {
  test("builds xray inbounds for catalog without panel HTTP", async () => {
    const prev = process.env.RELAY_E2E_LOCAL_XRAY;
    process.env.RELAY_E2E_LOCAL_XRAY = "1";
    const config = withDefaultRelayConfig({
      name: "e2e",
      entryAddresses: { ipv4: "172.30.0.10", ipv6: "fd90::10", wanInterface: "eth0" },
      exitAddresses: { ipv4: "172.30.0.20", ipv6: "fd90::20", wanInterface: "eth0", tlsName: "relay.test" },
    });
    const secrets = await generateRelayPairSecrets();
    const token = "11111111-1111-4111-8111-111111111111";
    const { xrayJson, secrets: out } = await provisionRelayExitLocalPanel({
      config,
      secrets,
      subscribers: [{ token, displayName: "t", disabled: false }],
    });
    expect(out.panelRealityByTag?.["relay-vision"]).toBeDefined();
    const parsed = JSON.parse(xrayJson) as { inbounds: { tag: string; port: number }[] };
    expect(parsed.inbounds.some((i) => i.tag === "relay-vision" && i.port === 9443)).toBe(true);
    const forbidden = new Set(["http", "h2", "h3"]);
    for (const inbound of parsed.inbounds) {
      const stream = (inbound as { streamSettings?: { network?: string } }).streamSettings;
      if (stream?.network && forbidden.has(stream.network)) {
        throw new Error(`forbidden xray network ${stream.network} on ${inbound.tag}`);
      }
    }
    const h3 = parsed.inbounds.find((i) => i.tag === "relay-h3") as {
      streamSettings?: { network?: string; xhttpSettings?: unknown };
    };
    expect(h3?.streamSettings?.network).toBe("xhttp");
    expect(h3?.streamSettings?.xhttpSettings).toBeDefined();
    const xhttp = parsed.inbounds.find((i) => i.tag === "relay-xhttp") as {
      settings?: { clients?: { flow?: string }[] };
      streamSettings?: { network?: string };
    };
    expect(xhttp?.streamSettings?.network).toBe("xhttp");
    for (const c of xhttp?.settings?.clients ?? []) {
      expect(c.flow).toBeUndefined();
    }
    const routing = JSON.parse(xrayJson) as {
      routing: { rules: { ip?: string[]; outboundTag?: string }[] };
    };
    const directExit = routing.routing.rules.find(
      (r) => r.outboundTag === "direct" && r.ip?.includes("172.30.0.20"),
    );
    expect(directExit).toBeDefined();
    const visionDirect = routing.routing.rules.find(
      (r) =>
        r.outboundTag === "direct" &&
        Array.isArray((r as { inboundTag?: string[] }).inboundTag) &&
        (r as { inboundTag: string[] }).inboundTag.includes("relay-vision"),
    );
    expect(visionDirect).toBeDefined();
    process.env.RELAY_E2E_LOCAL_XRAY = prev;
  });

  test("RELAY_E2E_DOCKER_VISION omits relay-vision xray inbound (sing-box sidecar owns :9443)", async () => {
    const prevLocal = process.env.RELAY_E2E_LOCAL_XRAY;
    const prevVision = process.env.RELAY_E2E_DOCKER_VISION;
    process.env.RELAY_E2E_LOCAL_XRAY = "1";
    process.env.RELAY_E2E_DOCKER_VISION = "1";
    const config = withDefaultRelayConfig({
      name: "e2e",
      relayE2eDockerMode: true,
      entryAddresses: { ipv4: "172.30.0.10", ipv6: "fd90::10", wanInterface: "eth0" },
      exitAddresses: { ipv4: "172.30.0.20", ipv6: "fd90::20", wanInterface: "eth0", tlsName: "relay.test" },
    });
    const secrets = await generateRelayPairSecrets();
    const { xrayJson } = await provisionRelayExitLocalPanel({
      config,
      secrets,
      subscribers: [{ token: "11111111-1111-4111-8111-111111111111", displayName: "t", disabled: false }],
    });
    const parsed = JSON.parse(xrayJson) as { inbounds: { tag: string }[] };
    expect(parsed.inbounds.some((i) => i.tag === "relay-vision")).toBe(false);
    process.env.RELAY_E2E_LOCAL_XRAY = prevLocal;
    process.env.RELAY_E2E_DOCKER_VISION = prevVision;
  });

  test("RELAY_E2E_DOCKER_VISION without relayE2eDockerMode still includes relay-vision inbound", async () => {
    const prevLocal = process.env.RELAY_E2E_LOCAL_XRAY;
    const prevVision = process.env.RELAY_E2E_DOCKER_VISION;
    process.env.RELAY_E2E_LOCAL_XRAY = "1";
    process.env.RELAY_E2E_DOCKER_VISION = "1";
    const config = withDefaultRelayConfig({
      name: "prod-like",
      entryAddresses: { ipv4: "203.0.113.10" },
      exitAddresses: { ipv4: "203.0.113.20", tlsName: "exit.test" },
    });
    const secrets = await generateRelayPairSecrets();
    const { xrayJson } = await provisionRelayExitLocalPanel({
      config,
      secrets,
      subscribers: [{ token: "11111111-1111-4111-8111-111111111111", displayName: "t", disabled: false }],
    });
    const parsed = JSON.parse(xrayJson) as { inbounds: { tag: string }[] };
    expect(parsed.inbounds.some((i) => i.tag === "relay-vision")).toBe(true);
    process.env.RELAY_E2E_LOCAL_XRAY = prevLocal;
    process.env.RELAY_E2E_DOCKER_VISION = prevVision;
  });
});