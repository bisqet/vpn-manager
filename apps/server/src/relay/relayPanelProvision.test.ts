import { describe, expect, mock, test } from "bun:test";
import { withDefaultRelayConfig } from "./defaults";
import { generateRelayPairSecrets } from "./keys";
import { relayExitPanelInboundCatalog } from "./relayPanelInboundCatalog";
import { provisionRelayExitPanel } from "./relayPanelProvision";

describe("provisionRelayExitPanel", () => {
  test("idempotent: patches xray and adds missing inbounds only", async () => {
    const config = withDefaultRelayConfig({
      name: "t",
      entryAddresses: { ipv4: "1.2.3.4" },
      exitAddresses: { ipv4: "5.6.7.8", tlsName: "exit.test" },
    });
    const catalog = relayExitPanelInboundCatalog(config);
    const tags = new Set<string>();
    const fetchFn = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/login")) {
        return new Response(JSON.stringify({ success: true }), {
          status: 200,
          headers: { "content-type": "application/json", "set-cookie": "3x-ui=sess; Path=/" },
        });
      }
      if (url.endsWith("/panel/xray/")) {
        return new Response(
          JSON.stringify({
            success: true,
            obj: JSON.stringify({
              xraySetting: { inbounds: [], outbounds: [], routing: { rules: [] } },
              outboundTestUrl: "https://example.test/204",
            }),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/panel/xray/update")) {
        return new Response(JSON.stringify({ success: true }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.includes("/panel/api/inbounds/list")) {
        return new Response(
          JSON.stringify({
            success: true,
            obj: [...tags].map((tag, i) => {
              const spec = catalog.find((s) => s.tag === tag);
              return {
                id: i + 1,
                tag,
                port: spec?.port ?? 9000 + i,
                settings: JSON.stringify({ clients: [{ id: "keep-me", email: "u@test" }] }),
              };
            }),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/panel/api/inbounds/update/")) {
        return new Response(JSON.stringify({ success: true }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.includes("/panel/api/inbounds/add")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { tag?: string };
        if (body.tag) tags.add(body.tag);
        return new Response(JSON.stringify({ success: true, obj: { id: 99, tag: body.tag } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/panel/api/server/restartXrayService")) {
        return new Response(JSON.stringify({ success: true }), { status: 200, headers: { "content-type": "application/json" } });
      }
      throw new Error(`unexpected ${url}`);
    });

    const secrets = await generateRelayPairSecrets();
    const first = await provisionRelayExitPanel({
      panelBaseUrl: "https://panel.test/",
      adminUsername: "admin",
      adminPassword: "pass",
      config,
      secrets,
      fetchFn: fetchFn as unknown as typeof fetch,
    });
    expect(first.ensuredInbounds.length).toBe(catalog.length);

    const second = await provisionRelayExitPanel({
      panelBaseUrl: "https://panel.test/",
      adminUsername: "admin",
      adminPassword: "pass",
      config,
      secrets,
      fetchFn: fetchFn as unknown as typeof fetch,
    });
    expect(second.ensuredInbounds.length).toBe(catalog.length);
    expect(tags.size).toBe(catalog.length);
  });
});