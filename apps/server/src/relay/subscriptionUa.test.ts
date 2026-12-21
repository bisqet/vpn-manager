import { describe, expect, test } from "bun:test";
import { pickSubscriptionFormat } from "./subscriptionUa";

describe("subscriptionUa", () => {
  test("Throne uses b64 not a custom format", () => {
    expect(pickSubscriptionFormat("Throne/1.0")).toBe("b64");
  });

  test("v2rayN uses json", () => {
    expect(pickSubscriptionFormat("v2rayN/6.0")).toBe("json");
  });

  test("SFA uses singbox", () => {
    expect(pickSubscriptionFormat("SFA/1.8")).toBe("singbox");
  });

  test("HiddifyNext UA containing 'like ClashMeta v2ray sing-box' uses hiddify", () => {
    expect(pickSubscriptionFormat("HiddifyNext/5.9.15 (android) like ClashMeta v2ray sing-box")).toBe("hiddify");
  });

  test("explicit suffix overrides UA", () => {
    expect(pickSubscriptionFormat("Throne/1.0", "json")).toBe("json");
  });
});