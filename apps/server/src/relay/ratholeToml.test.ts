import { describe, expect, test } from "bun:test";
import { withDefaultRelayConfig } from "./defaults";
import { renderRatholeServerToml, validateRatholeServicePorts } from "./ratholeToml";
import type { RelayPairSecrets } from "./types";

const secrets: RelayPairSecrets = {
  ratholeToken: "test-token-abcdefghij",
  noisePrivateKeyB64: "test-fixture-not-a-key", // pragma: allowlist secret
  noisePublicKeyB64: "test-fixture-not-a-key-pub",
  wgEntryPrivateKeyB64: "test-wg-entry-priv",
  wgEntryPublicKeyB64: "test-wg-entry-pub",
  wgExitPrivateKeyB64: "test-wg-exit-priv",
  wgExitPublicKeyB64: "test-wg-exit-pub",
  ssRuexitPassword: "test-ss-password",
  subscriptionSyncKey: "sync-key-abcdefghijklmnop",
};

describe("ratholeToml", () => {
  test("remaps hy2 entry port away from reserved 443", () => {
    const config = withDefaultRelayConfig({
      name: "test",
      entryAddresses: { ipv4: "203.0.113.2" },
      exitAddresses: { ipv4: "203.0.113.3" },
    });
    const hy2 = config.ratholeServices!.find((s) => s.name === "hy2")!;
    expect(hy2.entryBindPort).toBe(25443);
    expect(hy2.exitLocalPort).toBe(443);
    validateRatholeServicePorts(config.ratholeServices!, [80, 443]);
  });

  test("rejects bind on reserved tcp port", () => {
    const services = [
      {
        name: "bad",
        protocol: "tcp" as const,
        exitLocalPort: 9999,
        entryBindPort: 443,
        exitLocalHost: "127.0.0.1",
        entryBindHost: "0.0.0.0",
      },
    ];
    expect(() => validateRatholeServicePorts(services, [443])).toThrow();
  });

  test("server toml binds control on ipv6 any", () => {
    const config = withDefaultRelayConfig({
      name: "test",
      entryAddresses: { ipv4: "203.0.113.2", ipv6: "2001:db8::2" },
      exitAddresses: { ipv4: "203.0.113.3", ipv6: "2001:db8::3" },
    });
    const toml = renderRatholeServerToml(config, secrets, config.backbone!);
    expect(toml).toContain('bind_addr = "[::]:24680"');
    expect(toml).toContain("Noise_NK_25519_ChaChaPoly_BLAKE2s");
  });
});