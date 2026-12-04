import { describe, expect, test } from "bun:test";
import { withDefaultRelayConfig } from "./defaults";
import { generateRelayPairSecrets } from "./keys";
import { renderEntryRelayFiles, renderExitRelayFiles } from "./renderRelayBundle";

describe("renderRelayBundle idempotency", () => {
  test("same input yields identical file map", async () => {
    const config = withDefaultRelayConfig({
      name: "lab",
      entryAddresses: { ipv4: "203.0.113.10", ipv6: "2001:db8:1::10", wanInterface: "eth0" },
      exitAddresses: { ipv4: "203.0.113.20", ipv6: "2001:db8:1::20", wanInterface: "eth0" },
    });
    const secrets = await generateRelayPairSecrets();
    const a = renderEntryRelayFiles(config, secrets);
    const b = renderEntryRelayFiles(config, secrets);
    expect(a.files).toEqual(b.files);
    const exitA = renderExitRelayFiles(config, secrets);
    const exitB = renderExitRelayFiles(config, secrets);
    expect(exitA.files).toEqual(exitB.files);
  });

  test("entry fast.json routes ss-ruexit via direct-lo", async () => {
    const config = withDefaultRelayConfig({
      name: "lab",
      entryAddresses: { ipv4: "203.0.113.10" },
      exitAddresses: { ipv4: "203.0.113.20" },
    });
    const secrets = await generateRelayPairSecrets();
    const fast = JSON.parse(renderEntryRelayFiles(config, secrets).files["/etc/vpn-relay/fast.json"]!);
    const loRules = fast.route.rules.filter((r: { outbound?: string }) => r.outbound === "direct-lo");
    expect(loRules.length).toBeGreaterThanOrEqual(2);
    const ssRule = loRules.find((r: { port?: number[] }) => r.port?.includes(10880));
    expect(ssRule).toBeDefined();
    const wgHostRule = fast.route.rules.find(
      (r: { ip_cidr?: string[]; outbound?: string }) =>
        r.ip_cidr?.includes("10.67.67.1/32") && r.outbound === "direct-local",
    );
    expect(wgHostRule).toBeDefined();
  });
});