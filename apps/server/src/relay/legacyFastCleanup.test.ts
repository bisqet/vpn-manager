import { describe, expect, test } from "bun:test";
import { isFastRuProfileActive } from "./relayExitSubscriptionBuild";
import { relayPairConfigSchema } from "./types";
import {
  buildRemoveLegacyFastConfigShell,
  buildStopAndDisableLegacyVpnFastShell,
} from "./legacyFastCleanup";
import { resolveSidecarTls } from "./relayProfileNames";

describe("legacy Hysteria2 Fast cleanup", () => {
  test("stop/disable shell targets vpn-fast.service", () => {
    const shell = buildStopAndDisableLegacyVpnFastShell();
    expect(shell).toContain("systemctl stop 'vpn-fast.service'");
    expect(shell).toContain("systemctl disable 'vpn-fast.service'");
  });

  test("remove shell deletes fast.json variants", () => {
    const shell = buildRemoveLegacyFastConfigShell();
    expect(shell).toContain("/etc/vpn-relay/fast.json");
    expect(shell).toContain("fast.v4.json");
    expect(shell).toContain("fast.v6.json");
  });

  test("legacy stored secrets and config deserialize without enabling fast profile", () => {
    const config = relayPairConfigSchema.parse({
      name: "legacy",
      entryAddresses: { ipv4: "203.0.113.1" },
      exitAddresses: { ipv4: "203.0.113.2", tlsName: "relay.test" },
      sidecarTls: {
        verified: true,
        domain: "relay.test",
        entryCertPath: "/etc/letsencrypt/live/relay.test/fullchain.pem",
        entryKeyPath: "/etc/letsencrypt/live/relay.test/privkey.pem",
      },
    });
    const secrets = {
      entryHy2FastInbound: { tag: "hy2-fast" },
      entryFastJsonSnapshot: '{"legacy":true}',
      hy2ObfsPassword: "obfs-test-password-value",
    };
    expect(resolveSidecarTls(config).fastRuEnabled).toBe(false);
    expect(isFastRuProfileActive(config, secrets)).toBe(false);
  });
});