import { describe, expect, test } from "bun:test";
import { encodeSubTxtBody } from "./subscriptionBuild";
import {
  collectRotateCredentialPairs,
  v3PanelEmailForFlowGroup,
} from "./relaySubscriberRotateCredentials";
import { substituteLinksB64Field } from "./relaySubscriberCredentialSubstitute";

describe("v3PanelEmailForFlowGroup", () => {
  test("allocates distinct emails per flow group", () => {
    const base = "vpnmgr-sub-aaaa@relay.local";
    expect(v3PanelEmailForFlowGroup(base, "xtls-rprx-vision", 0)).toBe(base);
    expect(v3PanelEmailForFlowGroup(base, "xtls-rprx-vision", 1)).toBe(
      "vpnmgr-sub-aaaa-xtls-rprx-vision@relay.local",
    );
    expect(v3PanelEmailForFlowGroup(base, "", 1)).toBe("vpnmgr-sub-aaaa-g1@relay.local");
  });
});

describe("collectRotateCredentialPairs", () => {
  test("includes panel uuid, tuic, hy2 yaml, and fast.json passwords", () => {
    const prev = "aaaa1111-1111-4111-8111-111111111111";
    const next = "bbbb2222-2222-4222-8222-222222222222";
    const pairs = collectRotateCredentialPairs({
      previousToken: prev,
      newToken: next,
      displayName: "user-alpha",
      secrets: {
        panelImportedClients: [
          {
            email: "sub@relay.local",
            inboundId: 2,
            enable: true,
            uuid: "panel-old-id-1111",
            subscriberToken: prev,
          },
        ],
        hy2EntryUserPasswords: { "user-alpha": "fast-old-pass" },
      },
      config: {
        adoption: {
          sidecarAdoptions: [
            { slot: "hy2", hostConfigPath: "/opt/vpn-manager/test-hy2/config.yaml" },
            { slot: "tuic", hostConfigPath: "/opt/vpn-manager/test-tuic/config.json" },
          ],
        },
      } as import("./types").RelayPairConfig,
      onHostFiles: {
        "/opt/vpn-manager/test-hy2/config.yaml": `auth:\n  type: userpass\n  userpass:\n  user-alpha: "yaml-old-pass"\n`,
        "/etc/vpn-relay/fast.json": JSON.stringify({
          inbounds: [{ tag: "hy2-fast", users: [{ name: "user-alpha", password: "fast-old-pass" }] }],
        }),
        "/opt/vpn-manager/test-tuic/config.json": JSON.stringify({
          inbounds: [
            {
              users: [
                {
                  name: "user-alpha",
                  uuid: "tuic-old-uuid",
                  password: "tuic-old-pass",
                },
              ],
            },
          ],
        }),
      },
    });
    const fromSet = new Set(pairs.map((p) => p.from));
    expect(fromSet.has(prev)).toBe(true);
    expect(fromSet.has("panel-old-id-1111")).toBe(true);
    expect(fromSet.has("yaml-old-pass")).toBe(true);
    expect(fromSet.has("tuic-old-uuid")).toBe(true);
    expect(fromSet.has("tuic-old-pass")).toBe(true);
    for (const p of pairs) expect(p.to).toBe(next);
  });

  test("preRotatePanelClientIds substitutes VLESS uuids after secrets were rewritten", () => {
    const prev = "aaaa1111-1111-4111-8111-111111111111";
    const next = "bbbb2222-2222-4222-8222-222222222222";
    const pairs = collectRotateCredentialPairs({
      previousToken: prev,
      newToken: next,
      displayName: "user-alpha",
      secrets: {
        panelImportedClients: [
          {
            email: "sub@relay.local",
            inboundId: 2,
            enable: true,
            uuid: next,
            subscriberToken: next,
          },
        ],
      },
      preRotatePanelClientIds: ["panel-old-id-1111", "old-uuid-aaaa"],
    });
    const fromSet = new Set(pairs.map((p) => p.from));
    expect(fromSet.has("panel-old-id-1111")).toBe(true);
    expect(fromSet.has("old-uuid-aaaa")).toBe(true);
    expect(fromSet.has(next)).toBe(false);
  });
});

describe("substituteLinksB64Field", () => {
  test("substitutes inside base64-encoded subscription body", () => {
    const b64 = encodeSubTxtBody("vless://aaaa1111-1111-4111-8111-111111111111@203.0.113.20:443");
    const next = substituteLinksB64Field(b64, [
      { from: "aaaa1111-1111-4111-8111-111111111111", to: "bbbb2222-2222-4222-8222-222222222222" },
    ]);
    const decoded = Buffer.from(next, "base64").toString("utf8");
    expect(decoded).toContain("bbbb2222-2222-4222-8222-222222222222");
    expect(decoded).not.toContain("aaaa1111-1111-4111-8111-111111111111");
  });
});