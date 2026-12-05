import { describe, expect, test } from "bun:test";
import { patchEntryFastJsonForSubscribers } from "./entryFastJsonPatch";

describe("patchEntryFastJsonForSubscribers", () => {
  test("updates hy2-fast users from subscribers preserving other inbounds", () => {
    const snap = JSON.stringify(
      {
        inbounds: [
          {
            tag: "hy2-fast",
            type: "hysteria2",
            obfs: { type: "salamander", password: "obfs-unchanged" },
            users: [{ name: "old", password: "old-pass" }],
          },
          { tag: "wg", type: "wireguard" },
        ],
      },
      null,
      2,
    );
    const token = "11111111-1111-4111-8111-111111111111";
    const { text, secrets } = patchEntryFastJsonForSubscribers(
      snap,
      [{ token, disabled: false }],
      {},
    );
    const doc = JSON.parse(text) as { inbounds: { tag: string; obfs?: { password: string }; users?: unknown[] }[] };
    const hy2 = doc.inbounds.find((i) => i.tag === "hy2-fast")!;
    expect(hy2.obfs?.password).toBe("obfs-unchanged");
    expect(hy2.users).toEqual([{ name: token, password: token }]);
    expect(secrets.hy2EntryUserPasswords?.[token]).toBe(token);
  });
});