import { afterEach, describe, expect, it } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { panelTransferStatusQueryKey } from "../api/panelTransfer";
import VpnsPage, { type VpnProfile } from "./VpnsPage";

const basePanelTransferStatus = {
  instanceId: "11111111-2222-3333-4444-555555555555",
  role: "primary" as const,
  epoch: 1,
  standbySourceUrl: null,
  lastFencedAt: null,
  lastFencedReason: null,
  lastTransfer: null,
  lastPromote: null,
  activeJob: null,
  standbyMirror: null,
  standbyMirrors: [] as Array<{
    targetProfileId: number;
    panelUrl: string;
    panelHost: string;
    panelPort: number;
    syncIntervalMin: number;
    lastSyncAt: string | null;
    lastSyncStatus: "ok" | "error" | null;
    lastSyncError: string | null;
  }>,
  autoStandbyOnNewServer: false,
  autoStandby: { activeProfileId: null, pendingProfileIds: [], recentResults: [] },
};

function panelTransferStatusJson(standbyMirrors: typeof basePanelTransferStatus.standbyMirrors) {
  return JSON.stringify({ ...basePanelTransferStatus, standbyMirrors });
}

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
      if (url.includes("/api/panel-transfer/status")) {
        return new Response(panelTransferStatusJson([]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/host-netheal/status")) {
        return new Response(JSON.stringify({ timerActive: false, journalLines: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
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
    queryClient.setQueryData(panelTransferStatusQueryKey, basePanelTransferStatus);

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
    expect(text).toContain("Network self-heal");
    expect(text).toContain("Install / Reinstall");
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

  it("opens Clear server warning modal, lists artifacts, and calls POST /api/profiles/:id/clear on confirm", async () => {
    const profiles: VpnProfile[] = [
      {
        id: 1,
        label: "DE Exit",
        host: "198.51.100.20",
        sshPort: 22,
        sshUser: "root",
        serverStatus: "online",
        serverLatencyMs: 31,
        serverStatusError: null,
        serverStatusCheckedAt: "2026-12-21T10:00:00.000Z",
        createdAt: "2026-12-21T09:00:00.000Z",
        updatedAt: "2026-12-21T09:00:00.000Z",
      },
    ];

    const calls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if (url.includes("/api/panel-transfer/status")) {
        return new Response(panelTransferStatusJson([]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/api/profiles/1/clear") && init?.method === "POST") {
        return new Response(
          JSON.stringify({
            ok: true,
            dryRun: false,
            result: {
              profileId: 1,
              label: "DE Exit",
              host: "198.51.100.20",
              ok: true,
              stoppedUnits: ["vpn-relay.service", "vpn-fast.service"],
              removedPaths: ["/etc/vpn-relay"],
              closedFirewall: ["nft delete table ip ruexit_awg"],
              warnings: [],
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
    queryClient.setQueryData(panelTransferStatusQueryKey, basePanelTransferStatus);

    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <VpnsPage />
        </QueryClientProvider>,
      );
    });

    const clearBtn = Array.from(container.querySelectorAll("table button")).find(
      (btn) => btn.textContent?.trim() === "Clear server",
    );
    expect(clearBtn).toBeDefined();

    await act(async () => {
      clearBtn!.click();
    });

    const dialog = container.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    const dialogText = dialog!.textContent ?? "";
    expect(dialogText).toContain("Clear server “DE Exit”?");
    expect(dialogText).toContain("Active VPN connections");
    expect(dialogText).toContain("/etc/vpn-relay");
    expect(dialogText).toContain("will NOT be touched");

    const confirmBtn = Array.from(dialog!.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Clear server",
    );
    expect(confirmBtn).toBeDefined();

    await act(async () => {
      confirmBtn!.click();
    });

    expect(calls).toContain("POST /api/profiles/1/clear");
    expect(container.textContent).toContain("Cleared server “DE Exit”");
    expect(container.textContent).toContain("Stopped 2 unit(s), removed 1 path(s), closed 1 firewall rule(s).");
  });

  it("shows Go to standby panel only for profiles configured as hot standby mirrors", async () => {
    const standbyUrl = "https://198-51-100-30.sslip.io:2053/";
    const profiles: VpnProfile[] = [
      {
        id: 1,
        label: "Standby host",
        host: "198.51.100.30",
        sshPort: 22,
        sshUser: "root",
        serverStatus: "online",
        serverLatencyMs: 10,
        serverStatusError: null,
        serverStatusCheckedAt: "2026-12-21T10:00:00.000Z",
        createdAt: "2026-12-21T09:00:00.000Z",
        updatedAt: "2026-12-21T09:00:00.000Z",
      },
      {
        id: 2,
        label: "Plain server",
        host: "198.51.100.40",
        sshPort: 22,
        sshUser: "root",
        serverStatus: "online",
        serverLatencyMs: 12,
        serverStatusError: null,
        serverStatusCheckedAt: "2026-12-21T10:00:00.000Z",
        createdAt: "2026-12-21T09:00:00.000Z",
        updatedAt: "2026-12-21T09:00:00.000Z",
      },
    ];

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/panel-transfer/status")) {
        return new Response(
          panelTransferStatusJson([
            {
              targetProfileId: 1,
              panelUrl: standbyUrl,
              panelHost: "198-51-100-30.sslip.io",
              panelPort: 2053,
              syncIntervalMin: 15,
              lastSyncAt: null,
              lastSyncStatus: null,
              lastSyncError: null,
            },
          ]),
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
    queryClient.setQueryData(panelTransferStatusQueryKey, {
      ...basePanelTransferStatus,
      standbyMirrors: [
        {
          targetProfileId: 1,
          panelUrl: standbyUrl,
          panelHost: "198-51-100-30.sslip.io",
          panelPort: 2053,
          syncIntervalMin: 15,
          lastSyncAt: null,
          lastSyncStatus: null,
          lastSyncError: null,
        },
      ],
    });

    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <VpnsPage />
        </QueryClientProvider>,
      );
    });

    const links = Array.from(container.querySelectorAll("a")).filter(
      (a) => a.textContent?.trim() === "Go to standby panel",
    );
    expect(links.length).toBeGreaterThanOrEqual(1);
    expect(links[0]!.getAttribute("href")).toBe(standbyUrl);
    expect(links[0]!.getAttribute("target")).toBe("_blank");
    expect(links[0]!.getAttribute("rel")).toBe("noopener noreferrer");
    for (const link of links) {
      expect(link.getAttribute("href")).toBe(standbyUrl);
    }
    const tableRows = Array.from(container.querySelectorAll("table tbody tr"));
    const plainRow = tableRows.find((row) => row.textContent?.includes("Plain server"));
    expect(plainRow).toBeDefined();
    expect(
      plainRow!.querySelector('a[href="https://198-51-100-30.sslip.io:2053/"]'),
    ).toBeNull();
  });
});
