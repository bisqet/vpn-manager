import { describe, expect, test } from "bun:test";
import { injectSpaBasePath, isPublicSpaPath, isSpaFallbackPath } from "./spa";

describe("isSpaFallbackPath", () => {
  test("allows app routes and rejects traversal-like paths", () => {
    expect(isSpaFallbackPath("vpns")).toBe(true);
    expect(isSpaFallbackPath("settings/security")).toBe(true);
    expect(isSpaFallbackPath("profiles")).toBe(true);
    expect(isSpaFallbackPath("profiles/some-id")).toBe(true);
    expect(isSpaFallbackPath("etc/passwd")).toBe(false);
    expect(isSpaFallbackPath("assets/app.js")).toBe(false);
  });
});

describe("isPublicSpaPath", () => {
  test("allows only login route without session", () => {
    expect(isPublicSpaPath("login")).toBe(true);
    expect(isPublicSpaPath("vpns")).toBe(false);
    expect(isPublicSpaPath("chains")).toBe(false);
    expect(isPublicSpaPath("index.html")).toBe(false);
    expect(isPublicSpaPath("")).toBe(false);
  });
});

describe("injectSpaBasePath", () => {
  test("injects base href and window global immediately after head", () => {
    const html = `<!doctype html><html><head><meta charset="utf-8" /><script src="./assets/index.js"></script></head><body></body></html>`;
    const out = injectSpaBasePath(html, "secret1234567890");
    const headStart = out.indexOf("<head>");
    const basePos = out.indexOf('<base href="/secret1234567890/">');
    const scriptPos = out.indexOf("window.__VPN_MANAGER_BASE_PATH__");
    const assetPos = out.indexOf("./assets/index.js");
    expect(basePos).toBeGreaterThan(headStart);
    expect(scriptPos).toBeGreaterThan(basePos);
    expect(assetPos).toBeGreaterThan(scriptPos);
    expect(out).toContain('window.__VPN_MANAGER_BASE_PATH__="/secret1234567890"');
  });

  test("root deploy uses slash-only base", () => {
    const html = "<html><head></head></html>";
    const out = injectSpaBasePath(html, "");
    expect(out).toContain('<base href="/">');
    expect(out).toContain('window.__VPN_MANAGER_BASE_PATH__="/"');
  });
});
