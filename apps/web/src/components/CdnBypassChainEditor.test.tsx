import { describe, expect, test } from "bun:test";
import { act } from "react";
import ReactDOM from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement, useState } from "react";
import { CdnBypassChainEditor, newRandomCdnXhttpPath } from "./CdnBypassChainEditor";

function Harness(props: { entryProfileId: number; exitProfileId: number }) {
  const [provider, setProvider] = useState<"yandex-cdn" | "vk-cdn" | "custom">("yandex-cdn");
  const [deliveryDomain, setDeliveryDomain] = useState("");
  const [xhttpPath, setXhttpPath] = useState("/assets/v2/abc");

  return createElement(CdnBypassChainEditor, {
    entryProfileId: props.entryProfileId,
    exitProfileId: props.exitProfileId,
    originHost: "203.0.113.10",
    provider,
    onProviderChange: setProvider,
    deliveryDomain,
    onDeliveryDomainChange: setDeliveryDomain,
    xhttpPath,
    onXhttpPathChange: setXhttpPath,
  });
}

describe("CdnBypassChainEditor", () => {
  test("newRandomCdnXhttpPath uses /assets/v2/ prefix", () => {
    const path = newRandomCdnXhttpPath();
    expect(path.startsWith("/assets/v2/")).toBe(true);
    expect(path.length).toBeGreaterThan("/assets/v2/".length);
  });

  test("renders suggestions and setup guide", async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/cdn-domains")) {
        return new Response(
          JSON.stringify({
            exitProfileId: 2,
            entryProfileId: 1,
            domainsOnExit: [
              {
                domain: "cdn.test.example",
                provider: "vk-cdn",
                providerLabel: "VK CDN",
                usedPaths: ["/assets/v2/old"],
                suggestedPath: "/assets/v2/newpath",
                shareable: true,
              },
            ],
            domainsOnOtherOrigins: [{ domain: "other.cdn", originLabel: "EU exit" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = ReactDOM.createRoot(container);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    try {
      await act(async () => {
        root.render(
          createElement(
            QueryClientProvider,
            { client: queryClient },
            createElement(Harness, { entryProfileId: 1, exitProfileId: 2 }),
          ),
        );
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 40));
      });

      const text = container.textContent ?? "";
      expect(text).toContain("cdn.test.example");
      expect(container.querySelector('[data-testid="cdn-other-origin-warning"]')).toBeTruthy();
      expect(container.querySelector('[data-testid="cdn-setup-guide"]')).toBeTruthy();

      const suggestion = container.querySelector('[data-testid="cdn-suggestion-cdn.test.example"]') as
        | HTMLButtonElement
        | undefined;
      expect(suggestion).toBeTruthy();
      await act(async () => {
        suggestion!.click();
      });
      const deliveryInput = container.querySelector(
        'input[placeholder="cdn.example.com"]',
      ) as HTMLInputElement;
      expect(deliveryInput?.value).toBe("cdn.test.example");
    } finally {
      globalThis.fetch = origFetch;
      root.unmount();
      document.body.removeChild(container);
    }
  });
});