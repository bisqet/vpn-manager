import { describe, expect, test } from "bun:test";
import { isValidPanelHostOverride } from "./panelHostOverride";

describe("isValidPanelHostOverride", () => {
  test("accepts FQDN and TEST-NET IPs", () => {
    expect(isValidPanelHostOverride("panel-source.example.test")).toBe(true);
    expect(isValidPanelHostOverride("203.0.113.11")).toBe(true);
    expect(isValidPanelHostOverride("[2001:db8::1]")).toBe(true);
  });

  test("rejects whitespace and garbage", () => {
    expect(isValidPanelHostOverride("")).toBe(false);
    expect(isValidPanelHostOverride("bad host")).toBe(false);
    expect(isValidPanelHostOverride("foo/bar")).toBe(false);
  });
});