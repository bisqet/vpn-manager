import { describe, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import DiscordMonitoringPanel from "./DiscordMonitoringPanel";

const mockDiscordConfig = {
  enabled: false,
  webhookUrlConfigured: false,
  webhookUrlMasked: null,
  botTokenConfigured: false,
  botTokenMasked: null,
  channelId: "",
  channelIdMasked: "",
  probeIntervalSec: 20,
  alertThreshold: 2,
  alertCooldownSec: 300,
  config: {
    events: {
      serverDownRecovery: true,
      backboneDegradation: true,
      cdnFallbackFailure: true,
      highResourceUsage: false,
      scheduledSummary: true,
    },
    summary: { mode: "interval_hours" as const, intervalHours: 24 },
    resourceThresholds: { cpuPercent: 90, ramPercent: 90, diskPercent: 90 },
    latencyDegradeMs: 500,
  },
  updatedAt: new Date(0).toISOString(),
};

describe("DiscordMonitoringPanel", () => {
  async function renderPanel() {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url.includes("/api/monitoring/discord") && !url.includes("/test")) {
        return new Response(JSON.stringify(mockDiscordConfig), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <DiscordMonitoringPanel />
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

  test("does not render Live status table", async () => {
    const { container, cleanup } = await renderPanel();
    expect(container.textContent).not.toContain("Live status");
    expect(container.textContent).not.toContain("Monitoring off");
    cleanup();
  });

  test("renders collapsed setup guide and secret-field autofill hints", async () => {
    const { container, cleanup } = await renderPanel();
    const guide = container.querySelector('[data-testid="discord-setup-guide"]');
    expect(guide).toBeTruthy();
    expect(guide?.textContent).toContain("Setup guide");
    expect(guide?.textContent).toContain("Option 1: Webhook");
    expect((guide as HTMLDetailsElement).open).toBe(false);

    const form = container.querySelector("form");
    expect(form?.getAttribute("autocomplete")).toBe("off");

    const webhook = container.querySelector('input[name="discord_webhook_url"]') as HTMLInputElement;
    const botToken = container.querySelector('input[name="discord_bot_token"]') as HTMLInputElement;
    const channelId = container.querySelector('input[name="discord_channel_id"]') as HTMLInputElement;
    expect(webhook?.getAttribute("autocomplete")).toBe("new-password");
    expect(webhook?.getAttribute("data-lpignore")).toBe("true");
    expect(webhook?.getAttribute("data-1p-ignore")).toBe("true");
    expect(botToken?.getAttribute("autocomplete")).toBe("new-password");
    expect(botToken?.getAttribute("data-1p-ignore")).toBe("true");
    expect(channelId?.getAttribute("autocomplete")).toBe("one-time-code");
    expect(channelId?.getAttribute("inputmode")).toBe("numeric");
    expect(channelId?.getAttribute("data-lpignore")).toBe("true");
    expect(channelId?.getAttribute("data-1p-ignore")).toBe("true");

    cleanup();
  });
});