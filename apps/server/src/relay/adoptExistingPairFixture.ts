import { withDefaultRelayConfig } from "./defaults";
import { mergeConfigAdoption } from "./liveImportMerge";
import type { RelayPairConfig, RelayPairSecrets } from "./types";

/** Synthetic but realistic hand-built pair (TEST-NET-3 only). */
export function buildAdoptExistingPairFixture(): {
  config: RelayPairConfig;
  secrets: RelayPairSecrets;
  entryFiles: Record<string, string>;
  exitFiles: Record<string, string>;
} {
  const token = "a".repeat(24);
  const syncKey = "synckey1234567890123456";
  const obfsA = "obfs-password-alpha";
  const obfsB = "obfs-password-beta";
  const psk = "psk-shared-key-base64padding==";
  const config = mergeConfigAdoption(
    withDefaultRelayConfig({
      name: "adopted-pair",
      entryAddresses: { ipv4: "203.0.113.10", ipv6: "2001:db8::10", wanInterface: "eth0" },
      exitAddresses: { ipv4: "203.0.113.20", ipv6: "2001:db8::20", wanInterface: "eth0", tlsName: "exit.example" },
    }),
    {
      entryRouteFinal: "wg-fra",
      defaultDomainResolver: "local",
      entryNginxSubsConfPath: "/etc/nginx/conf.d/vpn-subs.conf",
      subsUsersArrayFormat: true,
      awgIfaceName: "awg-custom0",
      ruNftIpv4Prefixes: ["198.51.100.0/24", "203.0.113.0/24"],
      ratholeServiceNames: ["subs", "hy2", "hy2b", "h3", "awg", "tuic", "xreality", "vision", "selfsteal", "yahoo", "yahoo_slitok"],
      entryRoutingLists: {
        domainSuffixes: ["ru", "yandex.net", "vk.com"],
        geoipCidrs: ["77.75.153.0/24", "87.250.250.0/24"],
      },
      entryHy2FastInbound: {
        type: "hysteria2",
        tag: "hy2-fast",
        listen: "::",
        listen_port: 24443,
        obfs: { type: "salamander", password: obfsA },
        users: [{ name: "user-alpha", password: "hy2-user-pass-alpha" }],
        tls: {
          enabled: true,
          certificate_path: "/etc/letsencrypt/live/203.0.113.10/fullchain.pem",
          key_path: "/etc/letsencrypt/live/203.0.113.10/privkey.pem",
        },
      },
      panelInboundAdoptions: [
        {
          catalogTag: "relay-vision",
          existingInboundId: 1,
          existingInboundTag: "live-vision",
          port: 9443,
        },
      ],
    },
  );

  const secrets: RelayPairSecrets = {
    ratholeToken: token,
    noisePrivateKeyB64: "noisePrivKeyBase64==",
    noisePublicKeyB64: "noisePubKeyBase64==",
    wgEntryPrivateKeyB64: "wgEntryPriv==",
    wgEntryPublicKeyB64: "wgEntryPub==",
    wgExitPrivateKeyB64: "wgExitPriv==",
    wgExitPublicKeyB64: "wgExitPub==",
    wgPresharedKeyB64: psk,
    ssRuexitPassword: "c3NyZWV4aXRwYXNz",
    subscriptionSyncKey: syncKey,
    hy2ObfsPassword: obfsA,
    hy2ObfsPasswordB: obfsB,
    hy2EntryUserPasswords: { "user-alpha": "hy2-user-pass-alpha" },
    tuicTlsCertPath: "/opt/vpn-manager/test-tuic/tuic.crt",
    tuicTlsKeyPath: "/opt/vpn-manager/test-tuic/tuic.key",
  };

  const subsUsers = [
    {
      name: "De-frankfurt-TEST",
      token: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      emails: ["test@example.com"],
      links: ["dGVzdC1saW5r"],
      xray: {},
      singbox: {},
      clash: null,
    },
  ];

  return {
    config,
    secrets,
    entryFiles: {},
    exitFiles: {
      "/root/vpn-subs/subs-users.json": JSON.stringify(subsUsers, null, 2) + "\n",
    },
  };
}