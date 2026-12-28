import { describe, expect, test } from "bun:test";
import { act } from "react";
import ReactDOM from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement, useState } from "react";
import { CdnBypassChainEditor, newRandomCdnXhttpPath } from "./CdnBypassChainEditor";

function Harness(props: { entryProfileId: number; exitProfileId: number; initialDomain?: string }) {
  const [provider, setProvider] = useState<"yandex-cdn" | "vk-cdn" | "custom">("yandex-cdn");
  const [deliveryDomain, setDeliveryDomain] = useState(props.initialDomain ?? "");
  const [xhttpPath, setXhttpPath] = useState("/assets/v2/abc");

  return createElement(CdnBypassChainEditor, {
    entryProfileId: props.entryProfileId,
    exitProfileId: props.exitProfileId,
    exitLabel: "Test exit",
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
  test("newRandomCdnXhttpPath uses /assets/v2/ prefix with 8 hex chars", () => {
    const path = newRandomCdnXhttpPath();
    expect(path.startsWith("/assets/v2/")).toBe(true);
    expect(path).toMatch(/^\/assets\/v2\/[0-9a-f]{8}$/);
  });

  const mockDomainsPayload = {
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
  };

  function renderWithDomain(
    container: HTMLDivElement,
    root: ReactDOM.Root,
    queryClient: QueryClient,
    initialDomain: string,
  ) {
    queryClient.setQueryData(["cdn-domains", 1, 2], mockDomainsPayload);
    return act(async () => {
      root.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(Harness, {
            entryProfileId: 1,
            exitProfileId: 2,
            initialDomain,
          }),
        ),
      );
    });
  }

  test("shows other-origin warning when typed domain matches", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = ReactDOM.createRoot(container);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    try {
      await renderWithDomain(container, root, queryClient, "other.cdn");
      expect(container.querySelector('[data-testid="cdn-other-origin-warning"]')).toBeTruthy();
    } finally {
      root.unmount();
      document.body.removeChild(container);
    }
  });

  test("shows reuse banner and Use this domain for shareable domain", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = ReactDOM.createRoot(container);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    try {
      await renderWithDomain(container, root, queryClient, "");
      expect(
        container.querySelector('[data-testid="cdn-domain-reuse-banner-cdn.test.example"]'),
      ).toBeTruthy();
      expect(container.textContent ?? "").toContain("Test exit");
      expect(container.querySelector('[data-testid="cdn-setup-guide"]')).toBeTruthy();
      const useBtn = container.querySelector(
        '[data-testid="cdn-use-domain-button-cdn.test.example"]',
      ) as HTMLButtonElement;
      await act(async () => {
        useBtn.click();
      });
      const deliveryInput = container.querySelector(
        'input[placeholder="cdn.example.com"]',
      ) as HTMLInputElement;
      expect(deliveryInput?.value).toBe("cdn.test.example");
    } finally {
      root.unmount();
      document.body.removeChild(container);
    }
  });
});