import { describe, expect, test } from "bun:test";
import { withDefaultRelayConfig } from "./defaults";
import { renderRatholeClientToml, renderRatholeServerToml } from "./ratholeToml";
import {
  FAST_EXIT_SS_PORT,
  MINIMAL_ENTRY_ROUTING_LISTS,
  renderEntryFastJson,
  renderExitFastJson,
  usesRatholeFastExit,
} from "./singboxFast";
import type { RelayPairConfig, RelayPairSecrets } from "./types";

const baseSecrets: RelayPairSecrets = {
  ratholeToken: "tok",
  noisePrivateKeyB64: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
  noisePublicKeyB64: "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=",
  wgEntryPrivateKeyB64: "CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC=",
  wgEntryPublicKeyB64: "DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD=",
  wgExitPrivateKeyB64: "EEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEE=",
  wgExitPublicKeyB64: "FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF=",
  ssRuexitPassword: "AAAAAAAAAAAAAAAAAAAAAA==",
  subscriptionSyncKey: "sync-key",
  hy2ObfsPassword: "obfs-password",
};

const ipv4VerifiedConfig: RelayPairConfig = withDefaultRelayConfig({
  name: "ipv4-pair",
  backboneTransport: "rathole",
  entryAddresses: { ipv4: "198.51.100.10", wanInterface: "ens3" },
  exitAddresses: { ipv4: "203.0.113.20", wanInterface: "ens3" },
  sidecarTls: {
    verified: true,
    domain: "sub.example.com",
    certPath: "/etc/certs/fullchain.pem",
    keyPath: "/etc/certs/privkey.pem",
    entryCertPath: "/etc/le/fullchain.pem",
    entryKeyPath: "/etc/le/privkey.pem",
  },
});

describe("singboxFast IPv4-only TSPU-safe rathole tunnel", () => {
  test("routes hy2-fast over ss-fast-exit via rathole when entry is IPv4-only", () => {
    expect(usesRatholeFastExit(ipv4VerifiedConfig)).toBe(true);

    const entry = JSON.parse(
      renderEntryFastJson(ipv4VerifiedConfig, baseSecrets, ipv4VerifiedConfig.backbone, MINIMAL_ENTRY_ROUTING_LISTS),
    );
    const exit = JSON.parse(
      renderExitFastJson(ipv4VerifiedConfig, baseSecrets, ipv4VerifiedConfig.backbone, "v4"),
    );

    expect(entry.route.final).toBe("ss-fast-exit");
    expect(entry.dns.servers[0].detour).toBe("ss-fast-exit");
    const ssOut = entry.outbounds.find((o: { tag: string }) => o.tag === "ss-fast-exit");
    expect(ssOut).toMatchObject({
      type: "shadowsocks",
      server: "127.0.0.1",
      server_port: FAST_EXIT_SS_PORT,
      udp_over_tcp: true,
    });

    const ssIn = exit.inbounds.find((i: { tag: string }) => i.tag === "ss-fast-exit");
    expect(ssIn).toMatchObject({
      type: "shadowsocks",
      listen: "127.0.0.1",
      listen_port: FAST_EXIT_SS_PORT,
    });

    const ratholeSrv = renderRatholeServerToml(ipv4VerifiedConfig, baseSecrets, ipv4VerifiedConfig.backbone);
    const ratholeCli = renderRatholeClientToml(ipv4VerifiedConfig, baseSecrets, ipv4VerifiedConfig.backbone, "v4");
    expect(ratholeSrv).toContain("[server.services.fast_exit]");
    expect(ratholeSrv).toContain(`bind_addr = "127.0.0.1:${FAST_EXIT_SS_PORT}"`);
    expect(ratholeCli).toContain("[client.services.fast_exit]");
    expect(ratholeCli).toContain(`local_addr = "127.0.0.1:${FAST_EXIT_SS_PORT}"`);
  });

  test("entry wg-fra peer includes exit endpoint for userspace wireguard", () => {
    const entry = JSON.parse(
      renderEntryFastJson(ipv4VerifiedConfig, baseSecrets, ipv4VerifiedConfig.backbone, MINIMAL_ENTRY_ROUTING_LISTS),
    );
    const wg = entry.endpoints.find((e: { tag: string }) => e.tag === "wg-fra");
    expect(wg.peers[0].address).toBe("203.0.113.20");
    expect(wg.peers[0].port).toBe(ipv4VerifiedConfig.backbone.wireguardPort);
    expect(wg.peers[0].persistent_keepalive_interval).toBe(15);
  });

  test("exit wg-ru listens for entry peer handshake", () => {
    const exit = JSON.parse(
      renderExitFastJson(ipv4VerifiedConfig, baseSecrets, ipv4VerifiedConfig.backbone, "v4"),
    );
    const wg = exit.endpoints.find((e: { tag: string }) => e.tag === "wg-ru");
    expect(wg.listen_port).toBe(ipv4VerifiedConfig.backbone.wireguardPort);
  });

  test("keeps WireGuard route when entry has IPv6", () => {
    const dualStack: RelayPairConfig = {
      ...ipv4VerifiedConfig,
      entryAddresses: { ...ipv4VerifiedConfig.entryAddresses, ipv6: "2001:db8::1" },
    };
    expect(usesRatholeFastExit(dualStack)).toBe(false);
    const entry = JSON.parse(
      renderEntryFastJson(dualStack, baseSecrets, dualStack.backbone, MINIMAL_ENTRY_ROUTING_LISTS),
    );
    expect(entry.route.final).toBe("wg-fra");
  });
});
