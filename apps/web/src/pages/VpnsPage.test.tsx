import { afterEach, describe, expect, it } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import VpnsPage, { type VpnProfile } from "./VpnsPage";

describe("VpnsPage", () => {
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

  it("renders server reachability badges, Check buttons, and no 3x-ui Setup or panel UI", async () => {
    const profiles: VpnProfile[] = [
      {
        id: 1,
        label: "RU Entry",
        host: "198.51.100.10",
        sshPort: 22,
        sshUser: "root",
        serverStatus: "online",
        serverLatencyMs: 42,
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
        serverStatus: "unreachable",
        serverLatencyMs: null,
        serverStatusError: "Connection timed out",
        serverStatusCheckedAt: "2026-12-21T10:00:00.000Z",
        createdAt: "2026-12-21T09:00:00.000Z",
        updatedAt: "2026-12-21T09:00:00.000Z",
      },
    ];

    const calls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if (url.endsWith("/api/profiles/2/check") && init?.method === "POST") {
        return new Response(
          JSON.stringify({
            reachable: true,
            latencyMs: 55,
            checkedAt: "2026-12-21T10:05:00.000Z",
            profile: {
              ...profiles[1],
              serverStatus: "online",
              serverLatencyMs: 55,
              serverStatusError: null,
              serverStatusCheckedAt: "2026-12-21T10:05:00.000Z",
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify(profiles), {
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

    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <VpnsPage />
        </QueryClientProvider>,
      );
    });

    const text = container.textContent ?? "";
    expect(text).toContain("Online · 42 ms");
    expect(text).toContain("Unreachable");
    expect(text).toContain("Connection timed out");
    expect(text).toContain("Check all");
    expect(text).not.toContain("Setup");
    expect(text).not.toContain("Panel user");
    expect(text).not.toContain("Panel pass");
    expect(text).not.toContain("panel unreachable");

    // Click the second row's Check button
    const checkButtons = Array.from(container.querySelectorAll("table button")).filter(
      (btn) => btn.textContent?.trim() === "Check",
    );
    expect(checkButtons).toHaveLength(2);

    await act(async () => {
      checkButtons[1]!.click();
    });

    expect(calls).toContain("POST /api/profiles/2/check");
    expect(container.textContent).toContain("Online · 55 ms");
  });
});
