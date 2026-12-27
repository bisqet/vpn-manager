import { describe, expect, test } from "bun:test";
import { buildDisplayedCdnOriginWarning } from "./reverseTunnelCdnUi";

describe("reverseTunnelCdnUi", () => {
  const endpoints = [
    {
      deliveryDomain: "cdn-a.example.test",
      originServerLabel: "Relay exit",
      originIsPanel: false,
    },
    {
      deliveryDomain: "cdn-b.example.test",
      originServerLabel: "Panel host",
      originIsPanel: true,
    },
  ];

  test("buildDisplayedCdnOriginWarning uses live hint for typed domain", () => {
    const warning = buildDisplayedCdnOriginWarning({
      typedDomain: "cdn-a.example.test",
      savedDomain: "cdn-old.example.test",
      serverWarning: "Saved warning for old domain",
      endpoints,
    });
    expect(warning).toContain("Relay exit");
    expect(warning).not.toContain("Saved warning");
  });

  test("buildDisplayedCdnOriginWarning prefers server warning when domain matches saved", () => {
    const warning = buildDisplayedCdnOriginWarning({
      typedDomain: "cdn-old.example.test",
      savedDomain: "cdn-old.example.test",
      serverWarning: "Saved warning for old domain",
      endpoints,
    });
    expect(warning).toBe("Saved warning for old domain");
  });
});