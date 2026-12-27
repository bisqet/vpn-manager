import { describe, expect, test } from "bun:test";

describe("withAppBase", () => {
  test("prefixes API paths when base href is set on document", async () => {
    const base = document.createElement("base");
    base.setAttribute("href", "/secret/");
    document.head.appendChild(base);
    const { withAppBase } = await import("./basePath");
    expect(withAppBase("/api/auth/me")).toBe("/secret/api/auth/me");
    document.head.removeChild(base);
  });
});