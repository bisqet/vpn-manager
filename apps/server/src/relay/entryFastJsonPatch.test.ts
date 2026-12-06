import { describe, expect, test } from "bun:test";
import { patchEntryFastJsonHy2Users } from "./entryFastJsonPatch";

describe("patchEntryFastJsonHy2Users", () => {
  const snap = `{
  "inbounds": [
    {
      "type": "hysteria2",
      "tag": "hy2-fast",
      "users": [
        { "name": "user-alpha", "password": "pass-alpha" }
      ]
    }
  ]
}`;

  test("add touches only the new hy2 user block", () => {
    const { text, changed } = patchEntryFastJsonHy2Users(
      snap,
      { kind: "add", subscriber: { hy2UserName: "user-beta", password: "pass-beta" } },
      { hy2EntryUserPasswords: { "user-alpha": "pass-alpha" } },
    );
    expect(changed).toBe(true);
    expect(text).toContain('"user-beta"');
    expect(text).toContain('"user-alpha"');
    expect(text.split('"user-alpha"').length - 1).toBe(1);
    expect(text.length - snap.length).toBeLessThan(120);
    expect(text.slice(0, snap.indexOf('"users"'))).toBe(snap.slice(0, snap.indexOf('"users"')));
  });

  test("noop when user already present", () => {
    const { changed, text } = patchEntryFastJsonHy2Users(
      snap,
      { kind: "add", subscriber: { hy2UserName: "user-alpha", password: "pass-alpha" } },
      { hy2EntryUserPasswords: { "user-alpha": "pass-alpha" } },
    );
    expect(changed).toBe(false);
    expect(text).toBe(snap);
  });

  test("rotate only changes password field", () => {
    const { text, changed } = patchEntryFastJsonHy2Users(
      snap,
      { kind: "rotate", hy2UserName: "user-alpha", newPassword: "new-pass" },
      { hy2EntryUserPasswords: { "user-alpha": "pass-alpha" } },
    );
    expect(changed).toBe(true);
    expect(text).toContain('"new-pass"');
    expect(text).not.toContain("pass-alpha");
    const beforeUsers = snap.slice(snap.indexOf('"users"'));
    const afterUsers = text.slice(text.indexOf('"users"'));
    expect(afterUsers.split("\n").length).toBe(beforeUsers.split("\n").length);
  });
});