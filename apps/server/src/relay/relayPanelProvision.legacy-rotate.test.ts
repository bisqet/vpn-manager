import { describe, expect, test } from "bun:test";
import { clearPanelClientApiModeCacheForTests } from "../xui/panelClientApi";
import type { PanelMutationLedgerEntry } from "../xui/panelClientCompensate";
import { syncRelayExitPanelSubscribers } from "./relayPanelProvision";
import { withDefaultRelayConfig } from "./defaults";

describe("legacy panel rotate", () => {
  test("updates legacy VLESS client id on rotate", async () => {
    clearPanelClientApiModeCacheForTests();
    const updates: Record<string, unknown>[] = [];
    const fetchFn = async (url: string, init?: RequestInit) => {
      if (url.includes("/login")) {
        return new Response(JSON.stringify({ success: true }), {
          status: 200,
          headers: { "set-cookie": "3x-ui=s; Path=/" },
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
              {
                id: 2,
                tag: "relay-vision",
                settings: JSON.stringify({
                  clients: [
                    {
                      id: "old-uuid-aaaa",
                      email: "vpnmgr-sub-old@relay.local",
                      flow: "xtls-rprx-vision",
                      enable: true,
                    },
                  ],
                }),
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes("/updateClient/")) {
        const outer = JSON.parse(String(init?.body ?? "{}")) as { settings: string };
        const settings = JSON.parse(outer.settings) as { clients: Record<string, unknown>[] };
        updates.push(settings.clients[0]!);
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      if (url.includes("restartXrayService")) {
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    };
    const config = withDefaultRelayConfig({
      name: "p",
      entryAddresses: { publicIp: "203.0.113.10", tlsName: "entry.example" },
      exitAddresses: { publicIp: "203.0.113.20", tlsName: "exit.example" },
      adoption: {
        panelInboundAdoptions: [
          { catalogTag: "relay-vision", existingInboundId: 2, existingInboundTag: "relay-vision", port: 443, kind: "vision-reality-tcp" },
        ],
      },
    });
    const ledger: PanelMutationLedgerEntry[] = [];
    const newToken = "bbbb2222-2222-4222-8222-222222222222";
    const result = await syncRelayExitPanelSubscribers({
      panelBaseUrl: "https://panel.example.com/",
      adminUsername: "admin",
      adminPassword: "pass",
      config,
      secrets: {
        panelImportedClients: [
          {
            email: "vpnmgr-sub-old@relay.local",
            inboundId: 2,
            enable: true,
            uuid: "old-uuid-aaaa",
            subscriberToken: "aaaa1111-1111-4111-8111-111111111111",
          },
        ],
      },
      subscribers: [],
      target: {
        token: newToken,
        displayName: "Sub",
        disabled: false,
      },
      mutation: {
        kind: "rotate",
        subId: 1,
        previousToken: "aaaa1111-1111-4111-8111-111111111111",
      },
      ledger,
      fetchFn,
    });
    expect(updates).toHaveLength(1);
    expect(updates[0]?.id).toBe(newToken);
    expect(updates[0]?.flow).toBe("xtls-rprx-vision");
    expect(ledger).toHaveLength(1);
    expect(ledger[0]?.op).toBe("update");
    if (ledger[0]?.op === "update") {
      expect(ledger[0].clientId).toBe(newToken);
    }
    expect(result.preRotatePanelClientIds).toContain("old-uuid-aaaa");
  });
});