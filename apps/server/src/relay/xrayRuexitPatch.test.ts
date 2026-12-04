import { describe, expect, test } from "bun:test";
import { patchXrayServerRuexit } from "./xrayRuexitPatch";

describe("xrayRuexitPatch", () => {
  test("adds ru-bal and ru-exit outbound", () => {
    const base = {
      inbounds: [{ tag: "api", protocol: "dokodemo-door" }],
      outbounds: [
        { tag: "direct", protocol: "freedom" },
        { tag: "blocked", protocol: "blackhole" },
        { tag: "warp", protocol: "wireguard" },
      ],
      routing: {
        rules: [
          { type: "field", outboundTag: "api" },
          { type: "field", outboundTag: "blocked" },
          { type: "field", balancerTag: "chain" },
        ],
      },
    };
    const patched = patchXrayServerRuexit(base, "test-ss-password");
    expect(patched.outbounds.some((o) => o.tag === "ru-exit")).toBe(true);
    expect(patched.routing.balancers?.some((b) => b.tag === "ru-bal")).toBe(true);
    expect(patched.observatory?.probeInterval).toBe("15s");
  });
});