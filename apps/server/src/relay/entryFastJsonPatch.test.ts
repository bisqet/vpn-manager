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

  const twoUsers = `{
  "inbounds": [
    {
      "type": "hysteria2",
      "tag": "hy2-fast",
      "users": [
        { "name": "first-user", "password": "pass-first" },
        { "name": "second-user", "password": "pass-second" }
      ]
    }
  ]
}`;

  test("remove first hy2 user keeps valid JSON", () => {
    const { text, changed } = patchEntryFastJsonHy2Users(
      twoUsers,
      { kind: "remove", hy2UserName: "first-user" },
      { hy2EntryUserPasswords: { "first-user": "pass-first", "second-user": "pass-second" } },
    );
    expect(changed).toBe(true);
    expect(() => JSON.parse(text)).not.toThrow();
    expect(text).not.toMatch(/users":\s*\[\s*,/);
    expect(text).toContain("second-user");
    expect(text).not.toContain("first-user");
  });

  const threeUsers = `{
  "inbounds": [
    {
      "type": "hysteria2",
      "tag": "hy2-fast",
      "users": [
        { "name": "first-user", "password": "pass-first" },
        { "name": "second-user", "password": "pass-second" },
        { "name": "third-user", "password": "pass-third" }
      ]
    }
  ]
}`;

  test("remove middle hy2 user keeps valid JSON", () => {
    const three = threeUsers;
    const { text } = patchEntryFastJsonHy2Users(
      three,
      { kind: "remove", hy2UserName: "second-user" },
      {
        hy2EntryUserPasswords: {
          "first-user": "pass-first",
          "second-user": "pass-second",
          "third-user": "pass-third",
        },
      },
    );
    expect(() => JSON.parse(text)).not.toThrow();
    expect(text).toContain("first-user");
    expect(text).toContain("third-user");
    expect(text).not.toContain("second-user");
  });

  test("remove last hy2 user keeps valid JSON", () => {
    const { text } = patchEntryFastJsonHy2Users(
      twoUsers,
      { kind: "remove", hy2UserName: "second-user" },
      { hy2EntryUserPasswords: { "first-user": "pass-first", "second-user": "pass-second" } },
    );
    expect(() => JSON.parse(text)).not.toThrow();
    expect(text).toContain("first-user");
    expect(text).not.toContain("second-user");
  });

  test("remove sole hy2 user empties users array", () => {
    const { text } = patchEntryFastJsonHy2Users(
      snap,
      { kind: "remove", hy2UserName: "user-alpha" },
      { hy2EntryUserPasswords: { "user-alpha": "pass-alpha" } },
    );
    expect(() => JSON.parse(text)).not.toThrow();
    const doc = JSON.parse(text) as { inbounds: { users: unknown[] }[] };
    expect(doc.inbounds[0]!.users).toEqual([]);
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