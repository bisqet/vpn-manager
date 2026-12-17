import { describe, expect, test } from "bun:test";
import { rotateSubsUsersEntryCredentials } from "./relaySubsUsersLivePatch";

describe("rotate subs-users credentials", () => {
  const importEntry = `[{
  "name": "Sub",
  "token": "aaaa1111-1111-4111-8111-111111111111",
  "emails": ["sub@relay.local"],
  "links": [
    "vless://aaaa1111-1111-4111-8111-111111111111@203.0.113.20:443?type=tcp",
    "tuic://aaaa1111-1111-4111-8111-111111111111:aaaa1111-1111-4111-8111-111111111111@203.0.113.20:15831/",
    "hysteria2://old-hy2-pass@203.0.113.20:443"
  ],
  "xray": { "uuid": "aaaa1111-1111-4111-8111-111111111111" },
  "singbox": { "password": "aaaa1111-1111-4111-8111-111111111111" },
  "clash": null
}]`;

  test("rewrites token, tuic, vless, and hy2 password in place", () => {
    const next = rotateSubsUsersEntryCredentials(
      importEntry,
      "aaaa1111-1111-4111-8111-111111111111",
      "bbbb2222-2222-4222-8222-222222222222",
      [{ from: "old-hy2-pass", to: "bbbb2222-2222-4222-8222-222222222222" }],
    );
    expect(next).not.toBeNull();
    expect(next).toContain("bbbb2222-2222-4222-8222-222222222222");
    expect(next).not.toContain("aaaa1111-1111-4111-8111-111111111111");
    expect(next).not.toContain("old-hy2-pass");
    expect(() => JSON.parse(next!)).not.toThrow();
    const doc = JSON.parse(next!) as { links: string[] }[];
    expect(doc[0]!.links).toHaveLength(3);
  });
});