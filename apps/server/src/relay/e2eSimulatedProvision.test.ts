import { describe, expect, test } from "bun:test";
import { withDefaultRelayConfig } from "./defaults";
import { generateRelayPairSecrets } from "./keys";
import { renderEntryRelayFiles, renderExitRelayFiles } from "./renderRelayBundle";
import { backboneWatchStep, initBackboneWatchState } from "./backboneWatch";
import { buildUserSubscriptionBundle } from "./subscriptionBuild";
import { pickSubscriptionFormat } from "./subscriptionUa";

/**
 * Integration-style test without SSH: render both sides, exercise watcher + subscription pipeline.
 */
describe("simulated entry/exit provision", () => {
  test("end-to-end artifacts for lab addresses", async () => {
    const config = withDefaultRelayConfig({
      name: "sim",
      backboneTransport: "rathole",
      entryAddresses: { ipv4: "172.30.0.10", ipv6: "fd90::10", wanInterface: "eth0" },
      exitAddresses: { ipv4: "172.30.0.20", ipv6: "fd90::20", wanInterface: "eth0" },
    });
    const secrets = await generateRelayPairSecrets();
    const entry = renderEntryRelayFiles(config, secrets);
    const exit = renderExitRelayFiles(config, secrets);
    expect(entry.files["/etc/vpn-relay/rathole-server.toml"]).toContain("hy2");
    expect(exit.files["/etc/vpn-relay/rathole-client.v6.toml"]).toContain("fd90::10");
    expect(exit.files["/usr/local/sbin/vpn-backbone-watch.sh"]).toContain("BACK_LIMIT=10");

    let v6Blocked = false;
    const probe = (stack: "v4" | "v6") => {
      if (stack === "v6" && v6Blocked) return false;
      return true;
    };
    let st = initBackboneWatchState(probe);
    expect(st.active).toBe("v6");
    v6Blocked = true;
    let switched: string | null = null;
    for (let i = 0; i < 3; i++) {
      const step = backboneWatchStep(st, probe);
      st = step.state;
      if (step.switchedTo) switched = step.switchedTo;
    }
    expect(switched).toBe("v4");

    const bundle = buildUserSubscriptionBundle({
      name: "De-frankfurt-SIM",
      token: "testtoken1234567890",
      upload: 0,
      download: 0,
      total: 0,
      expire: 0,
      subTxtBody: Buffer.from("link1\n", "utf8").toString("base64"),
      xray: { routing: { rules: [{ balancerTag: "auto" }] } },
      singbox: { dns: {}, route: { rules: [{ ip_is_private: true }] } },
    });
    expect(bundle["xray.json"]).toContain("geoip:ru");
    expect(pickSubscriptionFormat("Hiddify/5.9")).toBe("hiddify");
  });
});