import { afterEach, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import App from "./App";
import { authQueryKey } from "./api/client";
import { panelTransferStatusQueryKey } from "./api/panelTransfer";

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
    expect(mobileNav?.textContent).toContain("Servers");
    expect(mobileNav?.textContent).toContain("Chains");
    expect(mobileNav?.textContent).toContain("Profiles");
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
  });

  it("renders standby banner outside vm-shell grid", async () => {
    globalThis.fetch = (async (url) => {
      const path = String(url);
      if (path.includes("/panel-transfer/status")) {
        return new Response(
          JSON.stringify({
            instanceId: "i1",
            role: "standby",
            epoch: 3,
            standbySourceUrl: null,
            lastFencedAt: null,
            lastFencedReason: null,
            lastTransfer: null,
            lastPromote: null,
            activeJob: null,
            standbyMirror: null,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    queryClient.setQueryData(authQueryKey, { user: { id: 1, username: "admin" } });
    queryClient.setQueryData(["profiles"], []);
    queryClient.setQueryData(panelTransferStatusQueryKey, {
      instanceId: "i1",
      role: "standby",
      epoch: 3,
      standbySourceUrl: null,
      lastFencedAt: null,
      lastFencedReason: null,
      lastTransfer: null,
      lastPromote: null,
      activeJob: null,
      standbyMirror: null,
    });

    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/vpns"]}>
            <App />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });

    const banner = container.querySelector(".vm-standby-banner");
    const shell = container.querySelector(".vm-shell");
    expect(banner).not.toBeNull();
    expect(shell).not.toBeNull();
    expect(shell?.contains(banner)).toBe(false);
  });

  it("responsive.css keeps six bottom tabs on one row at narrow widths with extra main padding", () => {
    const css = readFileSync(join(import.meta.dir, "styles", "responsive.css"), "utf8");
    expect(css).toContain("grid-template-columns: repeat(6, minmax(0, 1fr))");
    expect(css).toContain("calc(88px + env(safe-area-inset-bottom");
  });

  it("responsive.css gives desktop vm-sidebar full shell height and top-grouped nav", () => {
    const css = readFileSync(join(import.meta.dir, "styles", "responsive.css"), "utf8");
    const desktopSidebar = css.match(/\.vm-sidebar\s*\{[^}]+\}/)?.[0] ?? "";
    const desktopShell = css.match(/\.vm-shell\s*\{[^}]+\}/)?.[0] ?? "";
    const desktopMain = css.match(/\.vm-main\s*\{[^}]+\}/)?.[0] ?? "";
    expect(desktopSidebar).toContain("height: 100%");
    expect(desktopSidebar).toContain("justify-content: flex-start");
    expect(desktopSidebar).toContain("gap: 24px");
    expect(desktopSidebar).not.toContain("align-self: start");
    expect(desktopSidebar).not.toContain("justify-content: space-between");
    expect(desktopShell).toContain("overflow: hidden");
    expect(desktopShell).toContain("grid-template-rows: minmax(0, 1fr)");
    expect(desktopMain).toContain("overflow-y: auto");
  });

  it("responsive.css enforces safe-area padding, 44px touch targets, and 16px mobile inputs", () => {
    const css = readFileSync(join(import.meta.dir, "styles", "responsive.css"), "utf8");
    expect(css).toContain("env(safe-area-inset-bottom");
    expect(css).toContain("min-height: 44px");
    expect(css).toContain("font-size: 16px !important");
    expect(css).toContain(".vm-vpn-cards-mobile");
    expect(css).toContain(".vm-modal-dialog");
    expect(css).toContain(".vm-standby-banner");
    expect(css).toContain("flex-direction: column");
  });
});
