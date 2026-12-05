import { describe, expect, test } from "bun:test";
import { entryFastJsonFromSnapshot } from "./entryFastJsonSnapshot";
import { renderEntryRelayFiles } from "./renderRelayBundle";
import { withDefaultRelayConfig } from "./defaults";
import { mergeConfigAdoption } from "./liveImportMerge";
import type { RelayPairSecrets } from "./types";

describe("entryFastJsonSnapshot", () => {
  test("does not replace entry hy2 obfs with exit sidecar obfs password", () => {
    const entryObfs = "entry-only-obfs-secret-val";
    const exitObfs = "exit-sidecar-obfs-different";
    const snap = `{
  "inbounds": [
    {
      "type": "hysteria2",
      "tag": "hy2-fast",
      "obfs": { "type": "salamander", "password": "${entryObfs}" }
    }
  ],
  "endpoints": [{ "private_key": "wg==", "peers": [{ "public_key": "pub==" }] }]
}
`;
    const secrets: RelayPairSecrets = {
      ratholeToken: "t".repeat(24),
      noisePrivateKeyB64: "n",
      noisePublicKeyB64: "np",
      wgEntryPrivateKeyB64: "wgEntryPriv==",
      wgEntryPublicKeyB64: "wgEntryPub==",
      wgExitPrivateKeyB64: "wgExitPriv==",
      wgExitPublicKeyB64: "wgExitPub==",
      ssRuexitPassword: "ss-pass",
      subscriptionSyncKey: "synckey123456789012",
      hy2ObfsPassword: exitObfs,
      entryFastJsonSnapshot: snap,
    };
    const config = mergeConfigAdoption(
      withDefaultRelayConfig({
        name: "p",
        entryAddresses: { ipv4: "203.0.113.10" },
        exitAddresses: { ipv4: "203.0.113.20" },
      }),
      {
      entryFastRouteRules: [{ action: "sniff" }],
      entryFastDns: { servers: [] },
      entryFastOutbounds: [{ type: "direct", tag: "direct" }],
      },
    );
    const out = renderEntryRelayFiles(config, secrets).files["/etc/vpn-relay/fast.json"]!;
    expect(out).toBe(entryFastJsonFromSnapshot(snap));
    expect(out).toContain(entryObfs);
    expect(out).not.toContain(exitObfs);
  });
});