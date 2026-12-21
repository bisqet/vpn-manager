import { afterEach, describe, expect, it } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import ChainsPage from "./ChainsPage";

describe("ChainsPage delete confirmation modal", () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;
  const origFetch = globalThis.fetch;
  const origResizeObserver = globalThis.ResizeObserver;

  class MockResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }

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
    globalThis.ResizeObserver = origResizeObserver;
  });

  function makeFixtures() {
    const profiles = [
      {
        id: 1,
        label: "RU Entry",
        host: "198.51.100.10",
        sshPort: 22,
        sshUser: "root",
        serverStatus: "online",
        serverLatencyMs: 25,
        serverStatusError: null,
        serverStatusCheckedAt: "2026-12-21T10:00:00.000Z",
        createdAt: "2026-12-21T09:00:00.000Z",
        updatedAt: "2026-12-21T09:00:00.000Z",
      },
      {
        id: 2,
        label: "DE Exit",
        host: "198.51.100.20",
        sshPort: 22,
        sshUser: "root",
        serverStatus: "online",
        serverLatencyMs: 40,
        serverStatusError: null,
        serverStatusCheckedAt: "2026-12-21T10:00:00.000Z",
        createdAt: "2026-12-21T09:00:00.000Z",
        updatedAt: "2026-12-21T09:00:00.000Z",
      },
    ];
    const chains = [
      {
        id: 7,
        name: "RU -> DE",
        vpnProfileIds: [1, 2],
        hops: [
          { id: 10, position: 0, vpnProfileId: 1, label: "RU Entry" },
          { id: 11, position: 1, vpnProfileId: 2, label: "DE Exit" },
        ],
      },
    ];
    return { profiles, chains };
  }

  it("opens delete modal with server cleanup checked by default and sends ?cleanupServers=1", async () => {
    const { profiles, chains } = makeFixtures();
    const calls: string[] = [];

    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if (url.includes("/api/chains/7") && init?.method === "DELETE") {
        return new Response(
          JSON.stringify({
            ok: true,
            teardown: {
              attempted: true,
              hosts: [
                {
                  profileId: 1,
                  label: "RU Entry",
                  host: "198.51.100.10",
                  side: "entry",
                  ok: true,
                  stoppedUnits: ["vpn-relay.service"],
                  removedPaths: ["/etc/vpn-relay"],
                  closedFirewall: [],
                  warnings: [],
                },
              ],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/api/routing/")) {
        return new Response(
          JSON.stringify({ id: 1, name: "hop", chainHopId: 10, defaultAction: "direct", rules: [] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/api/profiles")) {
        return new Response(JSON.stringify(profiles), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify(chains), {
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
    queryClient.setQueryData(["profiles"], profiles);
    queryClient.setQueryData(["chains"], chains);

    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter><ChainsPage /></MemoryRouter>
        </QueryClientProvider>,
      );
    });

    const delBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Delete",
    );
    expect(delBtn).toBeDefined();

    await act(async () => {
      delBtn!.click();
    });

    const dialog = container.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    const checkbox = dialog!.querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(checkbox).not.toBeNull();
    expect(checkbox.checked).toBe(true);

    const confirmBtn = Array.from(dialog!.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Delete chain",
    );
    expect(confirmBtn).toBeDefined();

    await act(async () => {
      confirmBtn!.click();
    });

    expect(calls).toContain("DELETE /api/chains/7?cleanupServers=1");
  });

  it("allows unchecking server cleanup to delete DB-only", async () => {
    const { profiles, chains } = makeFixtures();
    const calls: string[] = [];

    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if (url.includes("/api/chains/7") && init?.method === "DELETE") {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/api/routing/")) {
        return new Response(
          JSON.stringify({ id: 1, name: "hop", chainHopId: 10, defaultAction: "direct", rules: [] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/api/profiles")) {
        return new Response(JSON.stringify(profiles), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify(chains), {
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
    queryClient.setQueryData(["profiles"], profiles);
    queryClient.setQueryData(["chains"], chains);

    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter><ChainsPage /></MemoryRouter>
        </QueryClientProvider>,
      );
    });

    const delBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Delete",
    );
    await act(async () => {
      delBtn!.click();
    });

    const dialog = container.querySelector('[role="dialog"]')!;
    const checkbox = dialog.querySelector('input[type="checkbox"]') as HTMLInputElement;
    await act(async () => {
      checkbox.click();
    });
    expect(checkbox.checked).toBe(false);

    const confirmBtn = Array.from(dialog.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Delete chain",
    );
    await act(async () => {
      confirmBtn!.click();
    });

    expect(calls).toContain("DELETE /api/chains/7");
    expect(calls).not.toContain("DELETE /api/chains/7?cleanupServers=1");
  });
});
