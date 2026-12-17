import { describe, expect, test } from "bun:test";
import { clearPanelClientApiModeCacheForTests } from "../xui/panelClientApi";
import { syncRelayExitPanelSubscribers } from "./relayPanelProvision";
import { withDefaultRelayConfig } from "./defaults";

describe("v3 add mixed flow groups", () => {
  test("uses distinct panel emails per flow group", async () => {
    clearPanelClientApiModeCacheForTests();
    const addBodies: { client: { email?: string; flow?: string }; inboundIds: number[] }[] = [];
    const fetchFn = async (url: string, init?: RequestInit) => {
      if (url.includes("/login")) {
        return new Response(JSON.stringify({ success: true }), {
          status: 200,
          headers: { "set-cookie": "3x-ui=s; Path=/" },
        });
      }
      if (url.includes("/panel/api/clients/add")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { client?: { email?: string } };
        if (body.client) addBodies.push(body as typeof addBodies[0]);
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      if (url.includes("/panel/api/inbounds/list")) {
        return new Response(
          JSON.stringify({
            success: true,
            obj: [
              {
                id: 10,
                tag: "xhttp-a",
                settings: JSON.stringify({ clients: [{ email: "e@relay.local", flow: "" }] }),
              },
              {
                id: 11,
                tag: "vision-a",
                settings: JSON.stringify({
                  clients: [{ email: "v@relay.local", flow: "xtls-rprx-vision" }],
                }),
              },
              {
                id: 12,
                tag: "vision-b",
                settings: JSON.stringify({
                  clients: [{ email: "v2@relay.local", flow: "xtls-rprx-vision" }],
                }),
              },
              {
                id: 13,
                tag: "xhttp-b",
                settings: JSON.stringify({ clients: [{ email: "e2@relay.local", flow: "" }] }),
              },
            ],
          }),
          { status: 200 },
        );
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
        subscriberDefaultPanelInboundTags: ["xhttp-a", "vision-a", "vision-b", "xhttp-b"],
        panelInboundAdoptions: [
          { catalogTag: "xhttp-a", existingInboundId: 10, existingInboundTag: "xhttp-a", port: 8443, kind: "xhttp-tls" },
          { catalogTag: "vision-a", existingInboundId: 11, existingInboundTag: "vision-a", port: 443, kind: "vision-reality-tcp" },
          { catalogTag: "vision-b", existingInboundId: 12, existingInboundTag: "vision-b", port: 444, kind: "vision-reality-tcp" },
          { catalogTag: "xhttp-b", existingInboundId: 13, existingInboundTag: "xhttp-b", port: 8453, kind: "xhttp-tls" },
        ],
      },
    });
    const { secrets } = await syncRelayExitPanelSubscribers({
      panelBaseUrl: "https://panel.example.com/",
      adminUsername: "admin",
      adminPassword: "pass",
      config,
      secrets: {},
      subscribers: [],
      target: { token: "cccc3333-3333-4333-8333-333333333333", displayName: "Sub", disabled: false },
      mutation: { kind: "add", subId: 1 },
      fetchFn,
    });
    const emails = addBodies.map((b) => b.client.email);
    expect(emails).toHaveLength(2);
    expect(new Set(emails).size).toBe(2);
    const stored = secrets.subscriberPanelEmailsByToken?.["cccc3333-3333-4333-8333-333333333333"];
    expect(stored?.length).toBe(2);
  });
});