import { describe, expect, test } from "bun:test";
import {
  buildDisplayedCdnOriginWarning,
  liveCdnOriginWarning,
  validateMgmtCdnWebSocketPath,
} from "./reverseTunnelCdnUi";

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

  test("liveCdnOriginWarning is silent when originIsPanel is unknown", () => {
    const warning = liveCdnOriginWarning("cdn-a.example.test", [
      {
        deliveryDomain: "cdn-a.example.test",
        originServerLabel: "Relay exit",
        originIsPanel: null,
      },
    ]);
    expect(warning).toBe(null);
  });

  test("validateMgmtCdnWebSocketPath rejects // and ..", () => {
    expect(validateMgmtCdnWebSocketPath("//")).toBeTruthy();
    expect(validateMgmtCdnWebSocketPath("/x/../y")).toBeTruthy();
    expect(validateMgmtCdnWebSocketPath("/safe-path")).toBe(null);
  });
});