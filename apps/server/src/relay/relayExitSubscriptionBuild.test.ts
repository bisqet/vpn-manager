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
  });
});