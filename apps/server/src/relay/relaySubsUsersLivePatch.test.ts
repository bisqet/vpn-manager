import { describe, expect, test } from "bun:test";
import { appendSubsUsersEntry, patchSubsUsersForMutation, subsUsersEntryKeysFromLive } from "./relaySubsUsersLivePatch";

const LIVE_SHAPE = `[
  {
    "name": "Existing Sub",
    "token": "00000000-0000-4000-8000-000000000001",
    "emails": ["existing@relay.local"],
    "links": [
      "vless://synthetic-a@127.0.0.1:443?type=tcp&security=reality&sni=synthetic.example#Existing"
    ],
    "xray": {},
    "singbox": {},
    "clash": null
  }
]
`;

describe("relaySubsUsersLivePatch", () => {
  test("add entry uses live schema keys only (no traffic fields)", () => {
    const keys = subsUsersEntryKeysFromLive(LIVE_SHAPE);
    expect(keys).not.toBeNull();
    expect(keys!.has("upload")).toBe(false);
    const next = appendSubsUsersEntry(LIVE_SHAPE, {
      name: "New",
      token: "00000000-0000-4000-8000-000000000002",
      emails: ["new@relay.local"],
      links: ["vless://synthetic-b@127.0.0.1:443#New"],
      xray: {},
      singbox: {},
      clash: null,
    });
    expect(next).not.toBeNull();
    expect(next).not.toContain('"upload"');
    const parsed = JSON.parse(next!) as Record<string, unknown>[];
    expect(parsed).toHaveLength(2);
    expect(Object.keys(parsed[1]).sort()).toEqual(Object.keys(parsed[0]).sort());
  });

  test("rotate updates token in place and preserves links blob", () => {
    const rotated = patchSubsUsersForMutation(
      LIVE_SHAPE,
      { display_name: "Existing Sub", token: "00000000-0000-4000-8000-000000000099" },
      { kind: "rotate", previousToken: "00000000-0000-4000-8000-000000000001", subId: 1 },
      [],
    );
    expect(rotated).not.toBeNull();
    expect(rotated).toContain("synthetic-a@127.0.0.1");
    expect(rotated).toContain("00000000-0000-4000-8000-000000000099");
    expect(rotated).not.toContain("00000000-0000-4000-8000-000000000001");
  });
});