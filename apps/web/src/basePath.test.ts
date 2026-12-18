import { describe, expect, test } from "bun:test";

describe("withAppBase", () => {
  test("prefixes API paths when base href is set", async () => {
    const prev = globalThis.window;
    // @ts-expect-error test shim
    globalThis.window = { __VPN_MANAGER_BASE_PATH__: "/secret/" };
    const { withAppBase } = await import("./basePath");
    expect(withAppBase("/api/auth/me")).toBe("/secret/api/auth/me");
    // @ts-expect-error restore
    globalThis.window = prev;
  });
});