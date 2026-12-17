import { describe, expect, test } from "bun:test";
import { isCompactTuicJson, patchTuicConfigUserInPlace, tuicIdentityForSubscriber } from "./relayTuicSidecarPatch";

const ARRAY_TUIC = `{"inbounds":[{"type":"tuic","users":[{"name":"tuic-user-alpha","uuid":"00000000-0000-4000-8000-0000000000aa","password":"00000000-0000-4000-8000-0000000000aa"}]}]}`;

const ONE_SPACE_TUIC = `{
 "inbounds": [
  {
   "type": "tuic",
   "users": [
    {
     "name": "tuic-user-alpha",
     "uuid": "00000000-0000-4000-8000-0000000000aa",
     "password": "00000000-0000-4000-8000-0000000000aa"
    }
   ]
  }
 ]
}
`;

describe("relayTuicSidecarPatch array users", () => {
  test("identity resolves tuic user name from live config by display_name", () => {
    const id = tuicIdentityForSubscriber(
      { display_name: "tuic-user-alpha", token: "00000000-0000-4000-8000-000000000099" },
      ARRAY_TUIC,
    );
    expect(id).toBe("tuic-user-alpha");
  });

  test("rotate updates matching array user without object-map corruption", () => {
    const next = patchTuicConfigUserInPlace(
      ARRAY_TUIC,
      "tuic-user-alpha",
      "00000000-0000-4000-8000-000000000099",
      "rotate",
      "00000000-0000-4000-8000-0000000000aa",
    );
    expect(next).not.toBeNull();
    expect(next).not.toContain('"0":');
    expect(next).toContain("00000000-0000-4000-8000-000000000099");
    expect(isCompactTuicJson(next!)).toBe(true);
  });

  test("rotate on 1-space-indented file changes only uuid/password fields", () => {
    const next = patchTuicConfigUserInPlace(
      ONE_SPACE_TUIC,
      "tuic-user-alpha",
      "00000000-0000-4000-8000-000000000099",
      "rotate",
      "00000000-0000-4000-8000-0000000000aa",
    );
    expect(next).not.toBeNull();
    expect(next!.length - ONE_SPACE_TUIC.length).toBeLessThan(200);
    expect(next).toContain("00000000-0000-4000-8000-000000000099");
    expect(next).not.toContain('"0":');
    expect(() => JSON.parse(next!)).not.toThrow();
  });

  test("remove drops only target user", () => {
    const next = patchTuicConfigUserInPlace(
      ARRAY_TUIC,
      "tuic-user-alpha",
      "",
      "remove",
    );
    expect(next).not.toBeNull();
    expect(next).toMatch(/"users"\s*:\s*\[\s*\]/);
  });
});