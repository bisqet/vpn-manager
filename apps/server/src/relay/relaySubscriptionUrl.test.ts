import { expect, test } from "bun:test";
import { buildRelaySubscriptionUrl } from "./relaySubscriptionUrl";

test("buildRelaySubscriptionUrl", () => {
  expect(buildRelaySubscriptionUrl("1.2.3.4", 8443, "abcd")).toBe("https://1.2.3.4:8443/sub/abcd");
});