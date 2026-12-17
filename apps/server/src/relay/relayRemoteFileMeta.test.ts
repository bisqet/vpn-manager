import { describe, expect, test } from "bun:test";
import { defaultRelaySecretFileMode, effectiveRelaySftpFileMode } from "./relayRemoteFileMeta";

describe("defaultRelaySecretFileMode", () => {
  test("secret-bearing paths default to 600", () => {
    expect(defaultRelaySecretFileMode("/etc/vpn-relay/rathole-server.toml")).toBe(0o600);
    expect(defaultRelaySecretFileMode("/etc/vpn-relay/fast.v4.json")).toBe(0o600);
    expect(defaultRelaySecretFileMode("/root/vpn-subs/subs-users.json")).toBe(0o600);
    expect(defaultRelaySecretFileMode("/etc/vpn-subs/synckey")).toBe(0o600);
    expect(defaultRelaySecretFileMode("/root/vpn-relay/tuic-server.json")).toBe(0o600);
  });

  test("non-secret paths default to 644", () => {
    expect(defaultRelaySecretFileMode("/etc/nginx/conf.d/vpn-subs.conf")).toBe(0o644);
  });

  test("upload enforces 0600 over existing 0644 for tuic config", () => {
    expect(
      effectiveRelaySftpFileMode("/root/vpn-relay/tuic/config.json", "{}", 0o644),
    ).toBe(0o600);
  });
});