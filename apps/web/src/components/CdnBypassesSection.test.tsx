/**
 * @vitest-environment happy-dom
 */
import { afterEach, describe, expect, it } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import CdnBypassesSection from "./CdnBypassesSection";

describe("CdnBypassesSection", () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;
  const origFetch = globalThis.fetch;

  afterEach(() => {
    if (root) {
      act(() => root?.unmount());
      root = null;
    }
    if (container) {
      container.remove();
      container = null;
    }
    globalThis.fetch = origFetch;
  });

  it("hides manual nginx block until configure-origin returns manualFallbackNginx", async () => {
    container = document.createElement("div");
    document.body.appendChild(container);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    root = createRoot(container);

    let configureCalls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";

      if (method === "GET" && url.endsWith("/api/cdn-endpoints")) {
        return new Response(
          JSON.stringify({
            endpoints: [
              {
                id: 7,
                label: "EU exit CDN",
                provider: "yandex-cdn",
                originProfileId: 2,
                originLabel: "EU Exit",
                originHost: "198.51.100.20",
                deliveryDomain: "cdn.example.com",
                cdnCnameTarget: null,
                xhttpPath: "/assets/v2/feed-e7",
                vlessencEnabled: true,
                originLockdown: "prep",
                quotaGuardEnabled: true,
                monthlyQuotaGb: 1000,
                listenPort: 20447,
                serviceName: "xray-cdn-e7",
                nginxConfName: "vpn-manager-cdn-e7.conf",
                roles: ["client-bypass"],
                edgeTokenMasked: "abcd…1234",
                notes: null,
                lastTest: null,
                attachedChainCount: 0,
                createdAt: "2026-01-01T00:00:00.000Z",
                updatedAt: "2026-01-01T00:00:00.000Z",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (method === "POST" && url.endsWith("/api/cdn-endpoints/7/configure-origin")) {
        configureCalls += 1;
        if (configureCalls === 1) {
          return new Response(
            JSON.stringify({
              ok: true,
              steps: [{ id: "remote_apply", ok: true, detail: "origin configured" }],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            ok: false,
            steps: [{ id: "remote_apply", ok: false, detail: "ssh failed" }],
            error: "configure-origin failed",
            manualFallbackNginx: "location /assets/v2/feed-e7 { proxy_pass http://127.0.0.1:20447; }",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
    }) as typeof fetch;

    await act(async () => {
      root!.render(
        createElement(QueryClientProvider, { client: queryClient }, createElement(CdnBypassesSection)),
      );
    });

    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(container.querySelector('[data-testid="cdn-manual-fallback-nginx"]')).toBeNull();

    const configureBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Configure origin"),
    );
    expect(configureBtn).toBeTruthy();

    await act(async () => {
      configureBtn!.click();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(container.querySelector('[data-testid="cdn-manual-fallback-nginx"]')).toBeNull();

    await act(async () => {
      configureBtn!.click();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(container.querySelector('[data-testid="cdn-manual-fallback-nginx"]')).toBeTruthy();
    expect(container.textContent).toContain("proxy_pass");
  });
});