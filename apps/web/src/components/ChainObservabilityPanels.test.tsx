import { describe, expect, test } from "bun:test";
import { act } from "react";
import ReactDOM from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  DistributedProfileStatsPanel,
  distributedProfileStatsHeaderSummary,
  distributedProfileWorstUptime24h,
} from "./ChainObservabilityPanels";
import type { DistributedProfileMetrics } from "../api/observability";

function makeProfile(
  overrides: Partial<DistributedProfileMetrics> & Pick<DistributedProfileMetrics, "profileKind" | "label">,
): DistributedProfileMetrics {
  return {
    enabled: true,
    traffic: {
      upload24h: 0,
      download24h: 0,
      total24h: 0,
      upload7d: 0,
      download7d: 0,
      total7d: 0,
      uploadAllTime: 0,
      downloadAllTime: 0,
      totalAllTime: 0,
      sinceResetAt: null,
    },
    availability: {
      pct24h: 100,
      pct7d: 100,
      probeOk24h: 10,
      probeFail24h: 0,
      lastProbeAt: null,
      lastLatencyMs: null,
      lastError: null,
      lastErrorAt: null,
      recentErrors: [],
      timeline24h: [],
    },
    ...overrides,
  };
}

const mockProfilesResponse = {
  relayPairId: 7,
  collectedAt: "2026-12-25T12:00:00.000Z",
  profiles: [
    makeProfile({
      profileKind: "hysteria2",
      label: "Hysteria2",
      traffic: {
        upload24h: 34 * 1024 * 1024,
        download24h: 1024 * 1024 * 1024,
        total24h: 0,
        upload7d: 0,
        download7d: 0,
        total7d: 0,
        uploadAllTime: 0,
        downloadAllTime: 0,
        totalAllTime: 0,
        sinceResetAt: null,
      },
      availability: { pct24h: 100, pct7d: 100, probeOk24h: 12, probeFail24h: 0, lastProbeAt: null, lastLatencyMs: 42, lastError: null, lastErrorAt: null, recentErrors: [], timeline24h: [] },
    }),
    makeProfile({
      profileKind: "vless-xhttp-h3",
      label: "VLESS XHTTP H3",
      availability: {
        pct24h: 61.5,
        pct7d: 80,
        probeOk24h: 8,
        probeFail24h: 5,
        lastProbeAt: null,
        lastLatencyMs: null,
        lastError: "parse_failed",
        lastErrorAt: null,
        recentErrors: [],
        timeline24h: [],
      },
    }),
  ],
};

describe("distributed profile stats helpers", () => {
  test("header summary includes profile count and 24h traffic totals", () => {
    const summary = distributedProfileStatsHeaderSummary(mockProfilesResponse.profiles);
    expect(summary).toContain("2 profiles");
    expect(summary).toContain("24h");
  });

  test("worst uptime picks minimum pct24h", () => {
    expect(distributedProfileWorstUptime24h(mockProfilesResponse.profiles)).toBe(61.5);
  });
});

describe("DistributedProfileStatsPanel", () => {
  async function renderPanel() {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url.includes("/api/observability/relay-pairs/7/distributed-profiles")) {
        return new Response(JSON.stringify(mockProfilesResponse), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = ReactDOM.createRoot(container);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <DistributedProfileStatsPanel relayPairId={7} />
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    return {
      container,
      cleanup: () => {
        globalThis.fetch = origFetch;
        root.unmount();
        document.body.removeChild(container);
      },
    };
  }

  test("starts collapsed and hides the per-profile table", async () => {
    const { container, cleanup } = await renderPanel();
    try {
      expect(container.querySelector('[data-testid="distributed-profile-stats-body"]')).toBeNull();
      expect(container.textContent).not.toContain("Per-protocol traffic");
      const toggle = container.querySelector('[data-testid="distributed-profile-stats-toggle"]');
      expect(toggle?.textContent).toContain("▸");
      expect(toggle?.textContent).toContain("Profiles health");
      expect(toggle?.textContent).toContain("2 profiles");
      expect(toggle?.textContent).toContain("61.5% worst uptime");
      expect(container.querySelector('[data-testid="distributed-profile-stats-refresh"]')).toBeTruthy();
    } finally {
      cleanup();
    }
  });

  test("expands and collapses when the toggle is clicked", async () => {
    const { container, cleanup } = await renderPanel();
    try {
      const toggle = container.querySelector('[data-testid="distributed-profile-stats-toggle"]') as HTMLButtonElement;
      await act(async () => {
        toggle.click();
      });
      expect(container.querySelector('[data-testid="distributed-profile-stats-body"]')).toBeTruthy();
      expect(container.textContent).toContain("Profiles health");
      expect(container.textContent).toContain("Hysteria2");
      expect(container.textContent).toContain("VLESS XHTTP H3");
      expect(toggle.textContent).toContain("▾");

      await act(async () => {
        toggle.click();
      });
      expect(container.querySelector('[data-testid="distributed-profile-stats-body"]')).toBeNull();
      expect(toggle.textContent).toContain("▸");
    } finally {
      cleanup();
    }
  });

  test("refresh button does not expand the panel", async () => {
    const { container, cleanup } = await renderPanel();
    try {
      const refresh = container.querySelector('[data-testid="distributed-profile-stats-refresh"]') as HTMLButtonElement;
      await act(async () => {
        refresh.click();
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(container.querySelector('[data-testid="distributed-profile-stats-body"]')).toBeNull();
    } finally {
      cleanup();
    }
  });
});