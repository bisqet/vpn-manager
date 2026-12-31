import { describe, expect, test } from "bun:test";
import { resolveSubscriptionCacheVariantKeyFromRequest } from "./subscriptionCacheHeaders";

describe("resolveSubscriptionCacheVariantKeyFromRequest", () => {
  test("Throne UA uses .throne variant keys", () => {
    expect(
      resolveSubscriptionCacheVariantKeyFromRequest({
        path: "/sub/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
        userAgent: "Throne/1.4.1",
      }),
    ).toBe("b64.throne");
    expect(
      resolveSubscriptionCacheVariantKeyFromRequest({
        path: "/sub/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee/json",
        userAgent: "Throne/1.4.1",
      }),
    ).toBe("json.throne");
  });

  test("?format= overrides path suffix like live route", () => {
    expect(
      resolveSubscriptionCacheVariantKeyFromRequest({
        path: "/sub/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
        userAgent: "curl/8.0",
        formatQuery: "raw",
      }),
    ).toBe("raw");
    expect(
      resolveSubscriptionCacheVariantKeyFromRequest({
        path: "/sub/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
        userAgent: "Throne/1.4.1",
        formatQuery: "clash",
      }),
    ).toBe("clash.throne");
  });
});