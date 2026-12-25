import { describe, expect, test } from "bun:test";
import { entryFastJsonFromSnapshot } from "./entryFastJsonSnapshot";
import { renderEntryRelayFiles } from "./renderRelayBundle";
import { withDefaultRelayConfig } from "./defaults";
import { mergeConfigAdoption } from "./liveImportMerge";
import type { RelayPairSecrets } from "./types";

describe("entryFastJsonSnapshot", () => {
  test("snapshot helper preserves legacy fast.json verbatim", () => {
    const snap = `{"inbounds":[{"type":"hysteria2","tag":"hy2-fast"}]}\n`;
    expect(entryFastJsonFromSnapshot(snap)).toBe(snap);
  });

  test("rendered entry bundle omits fast.json even with legacy adoption metadata", () => {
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
      hy2ObfsPassword: "obfs",
      entryFastJsonSnapshot: '{"legacy":true}\n',
    };
    const config = mergeConfigAdoption(
      withDefaultRelayConfig({
        name: "p",
        entryAddresses: { ipv4: "203.0.113.10" },
        exitAddresses: { ipv4: "203.0.113.20" },
      }),
      {
        entryFastRouteRules: [],
        entryFastDns: { servers: [] },
        entryFastOutbounds: [{ type: "direct", tag: "direct" }],
      },
    );
    expect(renderEntryRelayFiles(config, secrets).files["/etc/vpn-relay/fast.json"]).toBeUndefined();
  });
});