import { describe, expect, test } from "bun:test";
import { isCensoredCountryCode, CENSORED_COUNTRY_CODES } from "./censoredCountries";
import {
  networkEnvironmentAfterCountryDetect,
  resolveEffectiveBackboneNetworkMode,
} from "./networkEnvironment";

describe("censored country list", () => {
  test("includes RU and CN", () => {
    expect(CENSORED_COUNTRY_CODES.has("RU")).toBe(true);
    expect(isCensoredCountryCode("ru")).toBe(true);
  });
});

describe("resolveEffectiveBackboneNetworkMode", () => {
  const cases: Array<
    [string, string, string, string, "auto" | "free" | "censored"]
  > = [
    ["inherit", "censored", "auto", "either censored hop", "censored"],
    ["inherit", "free", "free", "both free", "free"],
    ["inherit", "auto", "free", "mixed", "auto"],
    ["free", "censored", "auto", "override wins", "free"],
    ["censored", "free", "free", "override wins", "censored"],
  ];

  for (const [override, entry, exit, _label, want] of cases) {
    test(`${_label} → ${want}`, () => {
      expect(
        resolveEffectiveBackboneNetworkMode(
          entry as "auto" | "free" | "censored",
          exit as "auto" | "free" | "censored",
          override as "inherit" | "auto" | "free" | "censored",
        ),
      ).toBe(want);
    });
  }
});

describe("networkEnvironmentAfterCountryDetect", () => {
  test("auto + RU → censored when not locked", () => {
    expect(
      networkEnvironmentAfterCountryDetect({
        current: "auto",
        userLocked: false,
        countryCode: "RU",
      }),
    ).toBe("censored");
  });

  test("respects user lock", () => {
    expect(
      networkEnvironmentAfterCountryDetect({
        current: "free",
        userLocked: true,
        countryCode: "RU",
      }),
    ).toBe("free");
  });
});