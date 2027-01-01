import { describe, expect, test } from "bun:test";
import {
  parseVpnManagerEnvFile,
  subscriptionCacheRootFromEnvMap,
  subscriptionCacheWritesEnabledFromEnvMap,
  vpnManagerEnvTruthy,
} from "./subscriptionCacheVpnEnv";
import { subscriptionCacheWritesEnabled } from "./subscriptionCache";

describe("subscriptionCacheVpnEnv", () => {
  test("truthy flags match subscriptionCacheWritesEnabled", () => {
    for (const flag of ["1", "true", "TRUE", " yes ", "Yes"]) {
      expect(vpnManagerEnvTruthy(flag)).toBe(true);
    }
    expect(vpnManagerEnvTruthy("0")).toBe(false);
    expect(vpnManagerEnvTruthy("")).toBe(false);

    const map = parseVpnManagerEnvFile(`
# comment
VPN_MANAGER_SUBSCRIPTION_CACHE=true
VPN_MANAGER_SUBSCRIPTION_CACHE_DIR=/custom/subcache
`);
    expect(subscriptionCacheWritesEnabledFromEnvMap(map)).toBe(true);
    expect(subscriptionCacheRootFromEnvMap(map)).toBe("/custom/subcache");

    const prev = process.env.VPN_MANAGER_SUBSCRIPTION_CACHE;
    process.env.VPN_MANAGER_SUBSCRIPTION_CACHE = "yes";
    expect(subscriptionCacheWritesEnabled()).toBe(true);
    if (prev === undefined) delete process.env.VPN_MANAGER_SUBSCRIPTION_CACHE;
    else process.env.VPN_MANAGER_SUBSCRIPTION_CACHE = prev;
  });

  test("disabled flag overrides cache enable", () => {
    const map = parseVpnManagerEnvFile(`
VPN_MANAGER_SUBSCRIPTION_CACHE=1
VPN_MANAGER_SUBSCRIPTION_CACHE_DISABLED=yes
`);
    expect(subscriptionCacheWritesEnabledFromEnvMap(map)).toBe(false);
  });
});