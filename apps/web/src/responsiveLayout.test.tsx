import { afterEach, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import App from "./App";
import { authQueryKey } from "./api/client";

describe("mobile responsive layout & navigation", () => {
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

  it("renders mobile header, bottom navigation bar, and expandable More menu with secondary routes", async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify([]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as typeof fetch;

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    queryClient.setQueryData(authQueryKey, { user: { id: 1, username: "admin" } });
    queryClient.setQueryData(["profiles"], []);

    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/vpns"]}>
            <App />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    const mobileNav = container.querySelector('nav[aria-label="Mobile navigation"]');
    expect(mobileNav).not.toBeNull();
    expect(mobileNav?.textContent).toContain("VPNs");
    expect(mobileNav?.textContent).toContain("Chains");
    expect(mobileNav?.textContent).toContain("Users");
    expect(mobileNav?.textContent).toContain("Settings");
    expect(mobileNav?.textContent).toContain("More");

    const moreBtn = Array.from(mobileNav!.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("More"),
    );
    expect(moreBtn).toBeDefined();

    await act(async () => {
      moreBtn!.click();
    });

    const drawer = container.querySelector("#mobile-more-menu");
    expect(drawer).not.toBeNull();
    expect(drawer?.textContent).toContain("Routing");
    expect(drawer?.textContent).toContain("Import");
    expect(drawer?.textContent).toContain("Export");
  });

  it("responsive.css enforces safe-area padding, 44px touch targets, and 16px mobile inputs", () => {
    const css = readFileSync(join(import.meta.dir, "styles", "responsive.css"), "utf8");
    expect(css).toContain("env(safe-area-inset-bottom");
    expect(css).toContain("min-height: 44px");
    expect(css).toContain("font-size: 16px !important");
    expect(css).toContain(".vm-vpn-cards-mobile");
    expect(css).toContain(".vm-modal-dialog");
  });
});
