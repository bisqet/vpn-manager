import { describe, expect, test } from "bun:test";
import { clearPanelClientApiModeCacheForTests } from "../xui/panelClientApi";
import { syncRelayExitPanelSubscribers } from "./relayPanelProvision";
import { withDefaultRelayConfig } from "./defaults";

describe("v3 add flow per inbound", () => {
  test("uses xtls-rprx-vision from existing reality inbound clients", async () => {
    clearPanelClientApiModeCacheForTests();
    const addBodies: { client: { flow?: string }; inboundIds: number[] }[] = [];
    const fetchFn = async (url: string, init?: RequestInit) => {
      if (url.includes("/login")) {
        return new Response(JSON.stringify({ success: true }), {
          status: 200,
          headers: { "set-cookie": "3x-ui=s; Path=/" },
        });
      }
      if (url.includes("/panel/api/clients/add")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { client?: unknown };
        if (body.client) {
          addBodies.push(body as typeof addBodies[0]);
        }
        return new Response(JSON.stringify({ success: true }), { status: 200 });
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
                  clients: [{ email: "existing@relay.local", flow: "xtls-rprx-vision" }],
                }),
              },
              {
                id: 4,
                tag: "relay-xhttp",
                settings: JSON.stringify({ clients: [{ email: "x@relay.local", flow: "" }] }),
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
        subscriberDefaultPanelInboundTags: ["relay-vision", "relay-xhttp"],
        panelInboundAdoptions: [
          { catalogTag: "relay-vision", existingInboundId: 2, existingInboundTag: "relay-vision", port: 443, kind: "vision-reality-tcp" },
          { catalogTag: "relay-xhttp", existingInboundId: 4, existingInboundTag: "relay-xhttp", port: 8443, kind: "xhttp-tls" },
        ],
      },
    });
    await syncRelayExitPanelSubscribers({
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
    const vision = addBodies.find((b) => b.inboundIds.includes(2));
    expect(vision?.client.flow).toBe("xtls-rprx-vision");
  });
});