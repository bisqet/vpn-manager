import { afterEach, describe, expect, it } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import ProtocolProfilesPage from "./ProtocolProfilesPage";

describe("ProtocolProfilesPage", () => {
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

  it("renders vm-card sections with visible surface (background, border, radius)", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/protocol-profiles")) {
        return new Response(
          JSON.stringify({
            profiles: [
              {
                kind: "vless",
                key: "vless",
                label: "VLESS",
                transport: "tcp",
                defaultPorts: [443],
                role: "Primary client relay",
                chains: [],
                health: {
                  probeOk24h: 0,
                  probeFail24h: 0,
                  availabilityPct24h: null,
                  lastProbeAt: null,
                },
              },
            ],
            collectedAt: "2026-12-28T00:00:00.000Z",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("Not found", { status: 404 });
    }) as typeof fetch;

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <ProtocolProfilesPage />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    const cards = container.querySelectorAll(".vm-card");
    expect(cards.length).toBeGreaterThanOrEqual(2);

    for (const card of cards) {
      const el = card as HTMLElement;
      const background = el.style.background;
      expect(background === "#ffffff" || background === "rgb(255, 255, 255)").toBe(true);
      expect(el.style.borderRadius).toBe("16px");
      expect(el.style.border).toMatch(/1px solid/);
    }
  });
});