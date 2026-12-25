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

  test("classic stack does not render Hysteria2 Fast sing-box configs", async () => {
    const config = withDefaultRelayConfig({
      name: "lab",
      backboneTransport: "rathole",
      entryAddresses: { ipv4: "203.0.113.10" },
      exitAddresses: { ipv4: "203.0.113.20" },
    });
    const secrets = await generateRelayPairSecrets();
    const entry = renderEntryRelayFiles(config, secrets).files;
    const exit = renderExitRelayFiles(config, secrets).files;
    expect(entry["/etc/vpn-relay/fast.json"]).toBeUndefined();
    expect(entry["/usr/local/sbin/vpn-fast-check.sh"]).toBeUndefined();
    expect(exit["/etc/vpn-relay/fast.v4.json"]).toBeUndefined();
    expect(exit["/usr/local/sbin/vpn-fast-nat.sh"]).toBeUndefined();
    expect(entry["/etc/vpn-relay/rathole-server.toml"]).toBeDefined();
    expect(exit["/etc/vpn-relay/rathole-client.v4.toml"]).toBeDefined();
  });
});