import { describe, expect, test } from "bun:test";
import { HY2B_PORT, XHTTP_REALITY_PORT } from "../relayProfilePorts";
import { deadLegacyListenerPortsAfterSwitch } from "./subscriptionLinkDiff";

describe("deadLegacyListenerPortsAfterSwitch", () => {
  test("does not treat hy2 backup port 16443 as dead when re-homed", () => {
    const before = [
      `vless://x@203.0.113.1:${HY2B_PORT}?type=tcp#Hysteria2%20Backup`,
      `vless://x@203.0.113.1:${XHTTP_REALITY_PORT}?type=tcp#reality`,
    ];
    const after = [
      `vless://x@203.0.113.1:45123?type=tcp#Hysteria2%20Backup`,
      `vless://x@203.0.113.1:45111?type=tcp#reality`,
    ];
    expect(deadLegacyListenerPortsAfterSwitch(before, after)).not.toContain(HY2B_PORT);
    expect(deadLegacyListenerPortsAfterSwitch(before, after)).not.toContain(24443);
  });
});