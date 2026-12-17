import { describe, expect, test } from "bun:test";
import type { PanelMutationLedgerEntry } from "../xui/panelClientCompensate";
import { clearPanelClientApiModeCacheForTests } from "../xui/panelClientApi";
import { withDefaultRelayConfig } from "./defaults";
import { syncRelayExitPanelSubscribers } from "./relayPanelProvision";
import type { RelayPairConfig, RelayPairSecrets } from "./types";

const relayConfigShell = withDefaultRelayConfig({
  name: "test-pair",
  entryAddresses: { publicIp: "203.0.113.10", tlsName: "entry.example" },
  exitAddresses: { publicIp: "203.0.113.20", tlsName: "exit.example" },
});

function panelFetchMock(opts: { failAddAfter?: number }): typeof fetch {
  let addCalls = 0;
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/login")) {
      return new Response(JSON.stringify({ success: true, msg: "ok" }), {
        status: 200,
        headers: { "set-cookie": "3x-ui=synthetic-session; Path=/" },
      });
    }
    if (url.includes("/panel/api/clients/add")) {
      return new Response("", { status: 404 });
    }
    if (url.includes("/panel/api/inbounds/list")) {
      return new Response(
        JSON.stringify({
          success: true,
          obj: [
            { id: 2, tag: "in-a", settings: JSON.stringify({ clients: [] }) },
            { id: 4, tag: "in-b", settings: JSON.stringify({ clients: [] }) },
          ],
        }),
        { status: 200 },
      );
    }
    if (url.includes("/panel/api/inbounds/addClient")) {
      addCalls += 1;
      if (opts.failAddAfter !== undefined && addCalls > opts.failAddAfter) {
        throw new Error("synthetic legacy panel add failure");
      }
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }
    return new Response(JSON.stringify({ success: false, msg: "unmocked" }), { status: 404 });
  }) as typeof fetch;
}

const baseConfig: RelayPairConfig = {
  ...relayConfigShell,
  adoption: {
    subscriberDefaultPanelInboundTags: ["cat-a", "cat-b"],
    panelInboundAdoptions: [
      { catalogTag: "cat-a", existingInboundId: 2, existingInboundTag: "in-a", port: 443, kind: "vision-reality-tcp" },
      { catalogTag: "cat-b", existingInboundId: 4, existingInboundTag: "in-b", port: 444, kind: "vision-reality-tcp" },
    ],
    panelCatalog: [],
  },
};

describe("syncRelayExitPanelSubscribers adopted fixes", () => {
  test("add refuses when default subscriber inbounds cannot be inferred", async () => {
    const config: RelayPairConfig = {
      ...relayConfigShell,
      adoption: {
        panelInboundAdoptions: [
          { catalogTag: "empty", existingInboundId: 99, existingInboundTag: "empty", port: 10443, kind: "vision-reality-tcp" },
        ],
      },
    };
    await expect(
      syncRelayExitPanelSubscribers({
        panelBaseUrl: "https://panel.example.com/",
        adminUsername: "admin",
        adminPassword: "pass",
        config,
        secrets: {},
        subscribers: [],
        target: { token: "new-tok", displayName: "Sub", disabled: false },
        mutation: { kind: "add", subId: 1 },
        fetchFn: panelFetchMock({}),
      }),
    ).rejects.toThrow(/refusing add to all adopted inbounds/);
  });

  test("ledger records successful legacy adds before mid-sync failure", async () => {
    clearPanelClientApiModeCacheForTests();
    const ledger: PanelMutationLedgerEntry[] = [];
    const secrets: RelayPairSecrets = {};
    await expect(
      syncRelayExitPanelSubscribers({
        panelBaseUrl: "https://panel.example.com/",
        adminUsername: "admin",
        adminPassword: "pass",
        config: baseConfig,
        secrets,
        subscribers: [],
        target: { token: "cccc3333-3333-4333-8333-333333333333", displayName: "Sub", disabled: false },
        mutation: { kind: "add", subId: 1 },
        fetchFn: panelFetchMock({ failAddAfter: 1 }),
        ledger,
      }),
    ).rejects.toThrow("synthetic legacy panel add failure");
    expect(ledger).toHaveLength(1);
    expect(ledger[0]?.op).toBe("add");
    expect(ledger[0]?.inboundId).toBe(2);
  });
});