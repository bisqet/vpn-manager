import { describe, expect, test } from "bun:test";
import { parseSecretsFromEntryFiles, parseSubsUsersJson } from "./liveImportParse";

describe("liveImportParse", () => {
  test("entry rathole + wg", () => {
    const sec = parseSecretsFromEntryFiles({
      "/etc/vpn-relay/rathole-server.toml": 'default_token = "tok12345678"\nlocal_private_key = "noisePriv"\n',
      "/etc/vpn-relay/fast.json": JSON.stringify({
        endpoints: [{ private_key: "wgPriv", peers: [{ public_key: "wgPub" }] }],
        inbounds: [{ password: "sspass" }],
      }),
      "/etc/vpn-subs/synckey": "synckey123456789012",
    });
    expect(sec.ratholeToken).toBe("tok12345678");
    expect(sec.wgEntryPrivateKeyB64).toBe("wgPriv");
    expect(sec.ssRuexitPassword).toBe("sspass");
    expect(sec.subscriptionSyncKey).toBe("synckey123456789012");
  });

  test("subs users json object shape", () => {
    const u = parseSubsUsersJson(JSON.stringify({ users: [{ name: "a", token: "t".repeat(20) }] }));
    expect(u[0]!.displayName).toBe("a");
    expect(u[0]!.token).toBe("t".repeat(20));
  });

  test("subs users json array shape", () => {
    const u = parseSubsUsersJson(JSON.stringify([{ name: "b", token: "u".repeat(20), emails: [] }]));
    expect(u[0]!.displayName).toBe("b");
  });
});