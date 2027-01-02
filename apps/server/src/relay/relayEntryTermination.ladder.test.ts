import { describe, expect, test } from "bun:test";
import { entryForwardInboundTagsForPlan, planEntryTermination } from "./relayEntryTermination";
import { DEFAULT_RATHOLE_SERVICES, withDefaultRelayConfig } from "./defaults";
import { generateRelayPairSecrets } from "./keys";

describe("entry termination ladder forward tags", () => {
  test("early mode adds chain-dial-in to forwardInboundTags", async () => {
    const config = withDefaultRelayConfig({
      name: "lab",
      entryAddresses: { ipv4: "203.0.113.10" },
      exitAddresses: { ipv4: "203.0.113.20" },
      relayE2eDockerMode: true,
      allocatedPorts: {
        backboneLinkKey: "bb-test",
        shareBackbone: true,
        entry: {
          hy2: { port: 30_001, protocol: "udp", bindScope: "public", purpose: "hy2" },
        },
        exit: {
          hy2: { port: 30_001, protocol: "udp", bindScope: "public", purpose: "hy2" },
        },
      },
    });
    const secrets = await generateRelayPairSecrets();
    const compiled = {
      entry: {
        terminationMode: "early_terminate" as const,
        defaultAction: "use_chain" as const,
        rules: [{ matchKind: "domain" as const, matchValue: ".local.test", action: "direct" as const }],
      },
      exit: null,
    };
    const plan = planEntryTermination(compiled, config, secrets);
    expect(plan.early).toBe(true);
    const tags = entryForwardInboundTagsForPlan(DEFAULT_RATHOLE_SERVICES, plan);
    expect(tags).toContain("chain-dial-in");
    expect(tags.some((t) => t.startsWith("fwd-"))).toBe(true);
    expect(tags).toContain("fwd-selfsteal");
    expect(plan.passthroughServices).toContain("selfsteal");
    expect(plan.terminatedServices).not.toContain("selfsteal");
  });
});