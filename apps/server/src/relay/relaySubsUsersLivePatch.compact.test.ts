import { describe, expect, test } from "bun:test";
import {
  appendSubsUsersEntry,
  isCompactSubsUsersJson,
  patchSubsUsersForMutation,
  removeSubsUsersEntryByToken,
} from "./relaySubsUsersLivePatch";

const COMPACT = `[{"name":"Existing","token":"00000000-0000-4000-8000-000000000001","emails":["existing@relay.local"],"links":["vless://x"],"xray":{},"singbox":{},"clash":null},{"name":"RemoveMe","token":"00000000-0000-4000-8000-000000000002","emails":["remove@relay.local"],"links":[],"xray":{},"singbox":{},"clash":null}]`;

describe("subs-users compact JSON", () => {
  test("detects compact shape", () => {
    expect(isCompactSubsUsersJson(COMPACT)).toBe(true);
  });

  test("remove drops entry without adding newlines", () => {
    const next = removeSubsUsersEntryByToken(COMPACT, "00000000-0000-4000-8000-000000000002");
    expect(next).not.toBeNull();
    expect(isCompactSubsUsersJson(next!)).toBe(true);
    expect(next).not.toContain("00000000-0000-4000-8000-000000000002");
    expect(next).toContain("00000000-0000-4000-8000-000000000001");
  });

  test("compact delete preserves spacing style on remaining entry", () => {
    const spaced = `[{"name": "Existing", "token": "00000000-0000-4000-8000-000000000001", "emails": ["existing@relay.local"], "links": ["vless://x"], "xray": {}, "singbox": {}, "clash": null}, {"name": "RemoveMe", "token": "00000000-0000-4000-8000-000000000002", "emails": [], "links": [], "xray": {}, "singbox": {}, "clash": null}]`;
    const next = removeSubsUsersEntryByToken(spaced, "00000000-0000-4000-8000-000000000002");
    expect(next).toBe(
      `[{"name": "Existing", "token": "00000000-0000-4000-8000-000000000001", "emails": ["existing@relay.local"], "links": ["vless://x"], "xray": {}, "singbox": {}, "clash": null}]`,
    );
  });

  test("append keeps compact single-line file", () => {
    const one = `[{"name":"A","token":"00000000-0000-4000-8000-000000000011","emails":[],"links":[],"xray":{},"singbox":{},"clash":null}]`;
    const next = appendSubsUsersEntry(one, {
      name: "B",
      token: "00000000-0000-4000-8000-000000000012",
      emails: ["b@relay.local"],
      links: [],
      xray: {},
      singbox: {},
      clash: null,
    });
    expect(next).not.toBeNull();
    expect(isCompactSubsUsersJson(next!)).toBe(true);
    expect(next).toContain("00000000-0000-4000-8000-000000000012");
  });

  test("rotate token in place on compact file", () => {
    const next = patchSubsUsersForMutation(
      COMPACT,
      { display_name: "Existing", token: "00000000-0000-4000-8000-000000000099" },
      { kind: "rotate", previousToken: "00000000-0000-4000-8000-000000000001", subId: 1 },
      [],
    );
    expect(next).toContain("00000000-0000-4000-8000-000000000099");
    expect(isCompactSubsUsersJson(next!)).toBe(true);
  });
});