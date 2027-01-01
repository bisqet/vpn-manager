import "../../happydom-test-globals";
import { describe, expect, test } from "bun:test";
import { act } from "react";
import ReactDOM from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { LegacyConversionPanel } from "./LegacyConversionPanel";

describe("LegacyConversionPanel", () => {
  test("shows rollback after fresh load when conversion is switched (legacyEligible false)", async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/convert-to-isolated/status")) {
        return new Response(
          JSON.stringify({
            conversion: {
              active: true,
              state: "switched",
              reuseLegacyTier2Vhost: true,
              blocksStandardApply: true,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = ReactDOM.createRoot(container);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <LegacyConversionPanel
              relayPairId={7}
              legacyEligible={false}
              conversionStatusEnabled
              onUpdated={async () => {}}
            />
          </QueryClientProvider>,
        );
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 50));
      });
      const panel = container.querySelector('[data-testid="legacy-conversion-panel"]');
      expect(panel).not.toBeNull();
      const rollbackBtn = Array.from(container.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("Rollback"),
      );
      expect(rollbackBtn?.disabled).toBe(false);
      expect(container.textContent).toContain("State: switched");
    } finally {
      globalThis.fetch = origFetch;
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("shows rollback after fresh load when conversion is done", async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/convert-to-isolated/status")) {
        return new Response(
          JSON.stringify({
            conversion: {
              active: true,
              state: "done",
              reuseLegacyTier2Vhost: true,
              blocksStandardApply: false,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = ReactDOM.createRoot(container);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <LegacyConversionPanel
              relayPairId={8}
              legacyEligible={false}
              conversionStatusEnabled
              onUpdated={async () => {}}
            />
          </QueryClientProvider>,
        );
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 50));
      });
      expect(container.querySelector('[data-testid="legacy-conversion-panel"]')).not.toBeNull();
      expect(container.textContent).toContain("State: done");
      const rollbackBtn = Array.from(container.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("Rollback"),
      );
      expect(rollbackBtn?.disabled).toBe(false);
    } finally {
      globalThis.fetch = origFetch;
      await act(async () => root.unmount());
      container.remove();
    }
  });
});