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
    expect(loRules.length).toBeGreaterThanOrEqual(1);
    const ssRule = loRules.find((r: { port?: number[] }) => r.port?.includes(10880));
    expect(ssRule).toBeDefined();
    const wgHostRule = fast.route.rules.find(
      (r: { ip_cidr?: string[]; outbound?: string }) =>
        r.ip_cidr?.includes("10.67.67.1/32") && r.outbound === "direct-local",
    );
    expect(wgHostRule).toBeDefined();
    const localDns = fast.dns.servers.find((s: { tag?: string }) => s.tag === "local");
    const yandexDns = fast.dns.servers.find((s: { tag?: string }) => s.tag === "yandex");
    expect(localDns).toEqual({ tag: "local", address: "udp://1.1.1.1", detour: "wg-fra" });
    expect(yandexDns).toEqual({ tag: "yandex", address: "udp://77.88.8.8" });
  });

  test("vpn-fast-nat.sh and vpn-fast-check.sh revert systemd-resolved fast0 DNS hijack", async () => {
    const config = withDefaultRelayConfig({
      name: "lab",
      entryAddresses: { ipv4: "203.0.113.10" },
      exitAddresses: { ipv4: "203.0.113.20" },
    });
    const secrets = await generateRelayPairSecrets();
    const exitNat = renderExitRelayFiles(config, secrets).files["/usr/local/sbin/vpn-fast-nat.sh"]!;
    const entryCheck = renderEntryRelayFiles(config, secrets).files["/usr/local/sbin/vpn-fast-check.sh"]!;
    for (const script of [exitNat, entryCheck]) {
      expect(script).toContain("command -v resolvectl");
      expect(script).toContain("resolvectl status fast0");
      expect(script).toContain("resolvectl revert fast0");
    }
  });
});
