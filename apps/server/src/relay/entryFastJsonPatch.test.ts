import { describe, expect, test } from "bun:test";
import { patchEntryFastJsonHy2Users } from "./entryFastJsonPatch";

describe("patchEntryFastJsonHy2Users", () => {
  test("noop when hy2 users already match by name", () => {
    const snap = `{
  "inbounds": [
    {
      "tag": "hy2-fast",
      "type": "hysteria2",
      "users": [
        { "name": "user-alpha", "password": "hy2-user-pass-alpha" }
      ]
    }
  ]
}
`;
    const { text, changed } = patchEntryFastJsonHy2Users(
      snap,
      {
        kind: "sync",
        subscribers: [{ hy2UserName: "user-alpha", password: "hy2-user-pass-alpha" }],
      },
      { hy2EntryUserPasswords: { "user-alpha": "hy2-user-pass-alpha" } },
    );
    expect(changed).toBe(false);
    expect(text).toBe(snap);
  });

  test("adds user without reformatting entire document when possible", () => {
    const snap = `{
  "inbounds": [
    {
      "tag": "hy2-fast",
      "users": [
        { "name": "user-alpha", "password": "hy2-user-pass-alpha" }
      ]
    }
  ]
}
`;
    const token = "33333333-3333-4333-8333-333333333333";
    const { text, changed } = patchEntryFastJsonHy2Users(
      snap,
      {
        kind: "add",
        subscriber: { hy2UserName: "new-user", password: token },
      },
      { hy2EntryUserPasswords: { "user-alpha": "hy2-user-pass-alpha" } },
    );
    expect(changed).toBe(true);
    expect(text).toContain('"name": "new-user"');
    expect(text).toContain("user-alpha");
    expect(text).not.toBe(`{\n  "inbounds":`);
  });
});