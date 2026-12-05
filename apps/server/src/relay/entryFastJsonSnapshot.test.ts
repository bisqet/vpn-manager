import { describe, expect, test } from "bun:test";
import { applySecretsToEntryFastJsonSnapshot } from "./entryFastJsonSnapshot";
import type { RelayPairSecrets } from "./types";

describe("entryFastJsonSnapshot", () => {
  test("preserves inbound order and ss-ruexit network while refreshing secrets", () => {
    const snap = JSON.stringify(
      {
        inbounds: [
          { type: "shadowsocks", tag: "ss-ruexit", network: ["tcp", "udp"], password: "old" },
          { type: "hysteria2", tag: "hy2-fast", users: [{ name: "u1", password: "oldp" }] },
        ],
        endpoints: [{ private_key: "old", peers: [{ public_key: "oldpub" }] }],
      },
      null,
      2,
    );
    const secrets = {
      wgEntryPrivateKeyB64: "newWgPriv==",
      wgExitPublicKeyB64: "newWgPub==",
      ssRuexitPassword: "newSs",
      hy2EntryUserPasswords: { u1: "newHy2" },
    } as RelayPairSecrets;
    const out = applySecretsToEntryFastJsonSnapshot(snap, secrets);
    const doc = JSON.parse(out) as {
      inbounds: { tag: string; network?: string[]; password?: string }[];
    };
    expect(doc.inbounds[0]!.tag).toBe("ss-ruexit");
    expect(doc.inbounds[0]!.network).toEqual(["tcp", "udp"]);
    expect(doc.inbounds[1]!.tag).toBe("hy2-fast");
    expect(out).toContain("newWgPriv==");
    expect(out).toContain("newSs");
  });
});