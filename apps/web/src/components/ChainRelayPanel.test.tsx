import { describe, expect, test } from "bun:test";
import { act } from "react";
import ReactDOM from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import {
  ChainRelayPanel,
  deriveTlsCertPaths,
  formatBackboneTimelineBucketLabel,
  hasCustomTlsPaths,
  statusBadgeInfo,
  type ChainRelaySummary,
} from "./ChainRelayPanel";

describe("formatBackboneTimelineBucketLabel", () => {
  test("formats outage bucket hover text", () => {
    const label = formatBackboneTimelineBucketLabel({
      start_ts: "2030-06-15T19:55:00Z",
      end_ts: "2030-06-15T20:25:00Z",
      status: "outage",
      downtime_s: 10,
      outages: 1,
    });
    expect(label).toContain("Downtime: 10s (1 outage)");
  });
});

describe("ChainRelayPanel", () => {
  test("statusBadgeInfo maps relay statuses cleanly", () => {
    expect(statusBadgeInfo(undefined).label).toBe("Not applied");
    expect(statusBadgeInfo(undefined, true).label).toBe("Applying...");
    expect(
      statusBadgeInfo({
        relayPairId: 1,
        name: "pair",
        applyStatus: "applied",
        backboneActive: "v4",
        health: {
          backboneActive: "v4",
          backboneV4Healthy: true,
          backboneV6Healthy: null,
          lastCheckedAt: null,
          detail: null,
        },
        lastApplyError: null,
        lastApplyAt: "2026-12-20 12:00:00",
        stoppedAt: "2026-12-28T00:00:00.000Z",
        stopIncomplete: false,
        subscriberCount: 0,
        cdnFallbackEnabled: false,
        cdnProvider: null,
        cdnDeliveryDomain: null,
        cdnXhttpPath: null,
        cdnEndpointId: null,
        protocols: [],
      }).label,
    ).toBe("Stopped");
    expect(
      statusBadgeInfo({
        relayPairId: 1,
        name: "pair",
        applyStatus: "applied",
        backboneActive: "v4",
        health: {
          backboneActive: "v4",
          backboneV4Healthy: true,
          backboneV6Healthy: null,
          lastCheckedAt: null,
          detail: null,
        },
        lastApplyError: null,
        lastApplyAt: "2026-12-20 12:00:00",
        stoppedAt: null,
        stopIncomplete: false,
        subscriberCount: 1,
        cdnFallbackEnabled: false,
        cdnProvider: null,
        cdnDeliveryDomain: null,
        cdnXhttpPath: null,
        cdnEndpointId: null,
        protocols: ["Hysteria2", "TUIC", "VLESS Vision"],
      }).label,
    ).toBe("Ready");
    expect(
      statusBadgeInfo({
        relayPairId: 1,
        name: "pair",
        applyStatus: "error",
        backboneActive: null,
        health: {
          backboneActive: null,
          backboneV4Healthy: false,
          backboneV6Healthy: null,
          lastCheckedAt: null,
          detail: "ssh failed",
        },
        lastApplyError: "ssh failed",
        lastApplyAt: null,
        stoppedAt: null,
        subscriberCount: 0,
        cdnFallbackEnabled: false,
        cdnProvider: null,
        cdnDeliveryDomain: null,
        cdnXhttpPath: null,
        cdnEndpointId: null,
        protocols: ["Hysteria2", "TUIC", "VLESS Vision"],
      }).label,
    ).toBe("Error");
  });

  test("renders applied chain status, protocols, subscribers, and copy subscription URL", async () => {
    const relay: ChainRelaySummary = {
      relayPairId: 42,
      name: "ru-to-eu",
      applyStatus: "applied",
      backboneActive: "v4",
      health: {
        backboneActive: "v4",
        backboneV4Healthy: true,
        backboneV6Healthy: null,
        lastCheckedAt: "2026-12-20T12:00:00Z",
        detail: null,
      },
      lastApplyError: null,
      lastApplyAt: "2026-12-20 12:00:00",
      subscriberCount: 1,
      cdnFallbackEnabled: false,
      cdnProvider: null,
      cdnDeliveryDomain: null,
      cdnXhttpPath: null,
      cdnEndpointId: null,
      protocols: ["Hysteria2", "TUIC", "VLESS Vision"],
    };

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/users")) {
        return new Response(
          JSON.stringify({
            users: [
              {
                id: "user-7",
                name: "alice-phone",
                enabled: true,
                subscriptionPath: "/sub/tok-1",
                subscriptionUrl: "https://198-51-100-10.sslip.io:2053/sub/tok-1",
                chainIds: [1],
                chains: [
                  {
                    id: 1,
                    name: "ru-to-eu",
                    relayPairId: 42,
                    relaySubscriberId: 7,
                    applyStatus: "applied",
                    protocols: ["Hysteria2", "TUIC", "VLESS Vision"],
                  },
                ],
                createdAt: "2026-12-20 12:00:00",
                updatedAt: "2026-12-20 12:00:00",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/api/relay-pairs/42/subscribers/7/subscription-url")) {
        return new Response(
          JSON.stringify({ subscriptionUrl: "https://198-51-100-10.sslip.io:8443/sub/tok-1" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/api/observability/relay-pairs/")) {
        return new Response(
          JSON.stringify({ relayPairId: 42, profiles: [], collectedAt: new Date().toISOString() }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/api/observability/chains/")) {
        return new Response(
          JSON.stringify({
            chainId: 1,
            hopCount: 2,
            segments: [],
            rollup: { pct24h: null, segmentCount: 0, unhealthySegments: 0 },
            collectedAt: new Date().toISOString(),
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
            <MemoryRouter>
              <ChainRelayPanel hopCount={2}
                chainId={1}
                chainName="ru-to-eu"
                entryLabel="ru-node"
                exitLabel="eu-node"
                relay={relay}
                onChainUpdated={() => {}}
              />
            </MemoryRouter>
          </QueryClientProvider>,
        );
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });

      const text = container.textContent ?? "";
      expect(text).toContain("Ready");
      expect(text).toContain("Backbone OK");
      expect(text).toContain("Hysteria2");
      expect(text).toContain("TUIC");
      expect(text).toContain("VLESS Vision");
      expect(text).toContain("Re-apply");
      expect(text).toContain("alice-phone");
      expect(text).toContain("Advanced relay settings");

      // Click Copy subscription URL and verify the URL is revealed inline
      const copyBtn = Array.from(container.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("Copy subscription URL"),
      );
      expect(copyBtn).toBeTruthy();
      await act(async () => {
        copyBtn!.click();
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(container.textContent).toContain("/sub/tok-1");

      // CDN bypass card: no legacy RU label, compact when off, helper text + guide when enabled
      expect(container.textContent).not.toContain("Обход БС");
      const cdnToggle = Array.from(container.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("Whitelist / CDN bypass"),
      );
      expect(cdnToggle).toBeTruthy();
      await act(async () => {
        cdnToggle!.click();
      });
      expect(container.textContent).toContain("Off. Enable to add a whitelist bypass profile");
      expect(container.querySelector('[data-testid="cdn-setup-guide"]')).toBeNull();
      const checkbox = Array.from(container.querySelectorAll('input[type="checkbox"]')).find((el) =>
        el.parentElement?.textContent?.includes("Enable CDN bypass fallback in subscriptions"),
      ) as HTMLInputElement | undefined;
      expect(checkbox).toBeTruthy();
      await act(async () => {
        checkbox!.click();
      });
      const cdnText = container.textContent ?? "";
      expect(cdnText).toContain("HTTPS hostname clients connect through");
      expect(cdnText).toContain("Yandex Cloud CDN, VK Cloud CDN");
      expect(cdnText).toContain("Secret path on the exit nginx");
      expect(container.querySelector('[data-testid="cdn-setup-guide"]')).toBeTruthy();
      expect(cdnText).toContain("How to set up");
    } finally {
      globalThis.fetch = origFetch;
      root.unmount();
      document.body.removeChild(container);
    }
  });

  test("CDN bypass section starts collapsed when CDN is enabled on the relay", async () => {
    const relay: ChainRelaySummary = {
      relayPairId: 42,
      name: "ru-to-eu",
      applyStatus: "applied",
      backboneActive: "v4",
      health: {
        backboneActive: "v4",
        backboneV4Healthy: true,
        backboneV6Healthy: null,
        lastCheckedAt: null,
        detail: null,
      },
      lastApplyError: null,
      lastApplyAt: "2026-12-20 12:00:00",
      subscriberCount: 0,
      cdnFallbackEnabled: true,
      cdnProvider: "vk-cdn",
      cdnDeliveryDomain: "cdn.example.com",
      cdnXhttpPath: "/assets/v2/app",
      cdnEndpointId: null,
      protocols: ["Hysteria2", "TUIC", "VLESS Vision"],
    };

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ users: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as typeof fetch;

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = ReactDOM.createRoot(container);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <MemoryRouter>
              <ChainRelayPanel hopCount={2}
                chainId={1}
                chainName="ru-to-eu"
                entryLabel="ru-node"
                exitLabel="eu-node"
                relay={relay}
                onChainUpdated={() => {}}
              />
            </MemoryRouter>
          </QueryClientProvider>,
        );
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });

      expect(container.textContent).not.toContain("Enable CDN bypass fallback in subscriptions");
      const cdnToggle = Array.from(container.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("Whitelist / CDN bypass"),
      );
      expect(cdnToggle?.textContent).toContain("▸");
    } finally {
      globalThis.fetch = origFetch;
      root.unmount();
      document.body.removeChild(container);
    }
  });

  async function renderTls(sidecarTls: ChainRelaySummary["sidecarTls"]) {
    const relay: ChainRelaySummary = {
      relayPairId: 42, name: "ru-to-eu", applyStatus: "applied", backboneActive: "v4",
      health: { backboneActive: "v4", backboneV4Healthy: true, backboneV6Healthy: null, lastCheckedAt: null, detail: null },
      lastApplyError: null, lastApplyAt: null, subscriberCount: 0, cdnFallbackEnabled: false,
      cdnProvider: null, cdnDeliveryDomain: null, cdnXhttpPath: null, cdnEndpointId: null, protocols: [], sidecarTls,
    };
    const patches: any[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/tls-profiles")) patches.push(JSON.parse(String(init?.body)));
      if (url.endsWith("/api/users")) return new Response(JSON.stringify({ users: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = ReactDOM.createRoot(container);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <ChainRelayPanel hopCount={2} chainId={1} chainName="ru-to-eu" entryLabel="ru-node" exitLabel="eu-node" relay={relay} onChainUpdated={() => {}} />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    const btn = (txt: string) => Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes(txt))!;
    const click = async (el: HTMLElement) => { await act(async () => { el.click(); await new Promise((r) => setTimeout(r, 20)); }); };
    const type = async (el: HTMLInputElement, value: string) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, value);
        const Ev = (el.ownerDocument.defaultView as any).Event; el.dispatchEvent(new Ev("input", { bubbles: true }));
      });
    };
    const byPlaceholder = (p: string) => container.querySelector('input[placeholder="' + p + '"]') as HTMLInputElement;
    const byLabel = (l: string) => container.querySelector('input[aria-label="' + l + '"]') as HTMLInputElement;
    await click(btn("Verified TLS"));
    const cleanup = () => { globalThis.fetch = origFetch; root.unmount(); document.body.removeChild(container); };
    return { container, patches, btn, click, type, byPlaceholder, byLabel, cleanup };
  }

  test("deriveTlsCertPaths / hasCustomTlsPaths", () => {
    expect(deriveTlsCertPaths(" vpn.example.com ")).toEqual({
      certPath: "/etc/vpn-relay/certs/vpn.example.com/fullchain.pem",
      keyPath: "/etc/vpn-relay/certs/vpn.example.com/privkey.pem",
      entryCertPath: "/etc/letsencrypt/live/vpn.example.com/fullchain.pem",
      entryKeyPath: "/etc/letsencrypt/live/vpn.example.com/privkey.pem",
    });
    expect(deriveTlsCertPaths("").certPath).toBe("");
    expect(hasCustomTlsPaths("vpn.example.com", deriveTlsCertPaths("vpn.example.com"))).toBe(false);
    expect(hasCustomTlsPaths("vpn.example.com", { ...deriveTlsCertPaths("vpn.example.com"), keyPath: "/x/k.pem" })).toBe(true);
  });

  test("typing a TLS domain auto-derives paths (hidden in Advanced) and sends them on save; manual edit stops auto-overwrite", async () => {
    const h = await renderTls({ verified: true, domain: "", certPath: null, keyPath: null, entryCertPath: null, entryKeyPath: null });
    try {
      expect(h.container.querySelector('[data-testid="tls-advanced-paths"]')).toBeNull();
      expect(h.byLabel("Exit cert path")).toBeNull();
      await h.type(h.byPlaceholder("vpn.example.com"), "vpn.example.com");
      expect(h.container.textContent).toContain("auto-filled from this domain");
      await h.click(h.btn("Save TLS & profile settings"));
      expect(h.patches.at(-1).sidecarTls).toEqual({
        verified: true, domain: "vpn.example.com",
        certPath: "/etc/vpn-relay/certs/vpn.example.com/fullchain.pem",
        keyPath: "/etc/vpn-relay/certs/vpn.example.com/privkey.pem",
        entryCertPath: "/etc/letsencrypt/live/vpn.example.com/fullchain.pem",
        entryKeyPath: "/etc/letsencrypt/live/vpn.example.com/privkey.pem",
      });
      await h.click(h.btn("Advanced: custom certificate paths"));
      expect(h.byLabel("Exit cert path").value).toBe("/etc/vpn-relay/certs/vpn.example.com/fullchain.pem");
      await h.type(h.byLabel("Exit key path"), "/opt/certs/k.pem");
      expect(h.btn("Advanced: custom certificate paths").textContent).toContain("Custom paths");
      await h.type(h.byPlaceholder("vpn.example.com"), "relay.example.org");
      expect(h.byLabel("Exit cert path").value).toBe("/etc/vpn-relay/certs/vpn.example.com/fullchain.pem");
      await h.click(h.btn("Save TLS & profile settings"));
      expect(h.patches.at(-1).sidecarTls.keyPath).toBe("/opt/certs/k.pem");
      expect(h.patches.at(-1).sidecarTls.domain).toBe("relay.example.org");
      await h.click(h.btn("Reset to auto paths"));
      expect(h.byLabel("Exit key path").value).toBe("/etc/vpn-relay/certs/relay.example.org/privkey.pem");
    } finally { h.cleanup(); }
  });

  test("existing custom paths are preserved on load", async () => {
    const h = await renderTls({ verified: true, domain: "vpn.example.com", certPath: "/srv/tls/fc.pem", keyPath: "/srv/tls/pk.pem", entryCertPath: "/srv/tls/efc.pem", entryKeyPath: "/srv/tls/epk.pem" });
    try {
      expect(h.btn("Advanced: custom certificate paths").textContent).toContain("Custom paths");
      await h.type(h.byPlaceholder("vpn.example.com"), "vpn2.example.com");
      await h.click(h.btn("Save TLS & profile settings"));
      expect(h.patches.at(-1).sidecarTls).toMatchObject({ domain: "vpn2.example.com", certPath: "/srv/tls/fc.pem", keyPath: "/srv/tls/pk.pem", entryCertPath: "/srv/tls/efc.pem", entryKeyPath: "/srv/tls/epk.pem" });
    } finally { h.cleanup(); }
  });

  function appliedRelay(overrides: Partial<ChainRelaySummary> = {}): ChainRelaySummary {
    return {
      relayPairId: 42,
      name: "ru-to-eu",
      applyStatus: "applied",
      backboneActive: "v4",
      health: {
        backboneActive: "v4",
        backboneV4Healthy: true,
        backboneV6Healthy: null,
        lastCheckedAt: null,
        detail: null,
      },
      lastApplyError: null,
      lastApplyAt: "2026-12-20 12:00:00",
      stoppedAt: null,
      stopIncomplete: false,
      subscriberCount: 0,
      cdnFallbackEnabled: false,
      cdnProvider: null,
      cdnDeliveryDomain: null,
      cdnXhttpPath: null,
      cdnEndpointId: null,
      protocols: ["Hysteria2"],
      ...overrides,
    };
  }

  async function renderStopStartPanel(
    relay: ChainRelaySummary,
    fetchImpl: typeof fetch,
  ): Promise<{ container: HTMLDivElement; clicks: (label: string) => Promise<void>; cleanup: () => void }> {
    const origFetch = globalThis.fetch;
    globalThis.fetch = fetchImpl as typeof fetch;
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = ReactDOM.createRoot(container);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <ChainRelayPanel
              hopCount={2}
              chainId={1}
              chainName="ru-to-eu"
              entryLabel="ru-node"
              exitLabel="eu-node"
              relay={relay}
              onChainUpdated={() => {}}
            />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    const clicks = async (label: string) => {
      const btn = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes(label));
      if (!btn) throw new Error(`button not found: ${label}`);
      await act(async () => {
        btn.click();
        await new Promise((r) => setTimeout(r, 30));
      });
    };
    const clickLast = async (label: string) => {
      const buttons = Array.from(container.querySelectorAll("button")).filter((b) =>
        b.textContent?.includes(label),
      );
      const btn = buttons.at(-1);
      if (!btn) throw new Error(`button not found: ${label}`);
      await act(async () => {
        btn.click();
        await new Promise((r) => setTimeout(r, 30));
      });
    };
    return {
      container,
      clicks,
      clickLast,
      cleanup: () => {
        root.unmount();
        container.remove();
        globalThis.fetch = origFetch;
      },
    };
  }

  test("Stop chain opens the confirmation and confirming calls /stop", async () => {
    const posts: string[] = [];
    const h = await renderStopStartPanel(appliedRelay(), async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (init?.method === "POST" && url.includes("/stop")) posts.push(url);
      if (url.includes("previewSharedChains")) {
        return new Response(JSON.stringify({ sharedChains: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (init?.method === "POST" && url.includes("/stop")) {
        return new Response(
          JSON.stringify({ relayPair: appliedRelay({ stoppedAt: "2026-12-28T00:00:00.000Z" }), warnings: [] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/api/cdn-endpoints")) {
        return new Response(JSON.stringify({ endpoints: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ relayPair: appliedRelay() }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    try {
      expect(h.container.textContent).toContain("Stop chain");
      await h.clicks("Stop chain");
      expect(h.container.textContent).toContain("Stop chain?");
      await h.clickLast("Stop chain");
      await act(async () => {
        await new Promise((r) => setTimeout(r, 50));
      });
      expect(posts.some((u) => u.includes("/api/relay-pairs/42/stop"))).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  test("Start chain calls /start", async () => {
    const posts: string[] = [];
    const h = await renderStopStartPanel(
      appliedRelay({ stoppedAt: "2026-12-28T00:00:00.000Z" }),
      async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (init?.method === "POST" && url.includes("/start")) posts.push(url);
        if (url.includes("/api/cdn-endpoints")) {
          return new Response(JSON.stringify({ endpoints: [] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    );
    try {
      await h.clicks("Start chain");
      expect(posts.some((u) => u.includes("/api/relay-pairs/42/start"))).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  test("Retry stop appears when stopIncomplete", async () => {
    const h = await renderStopStartPanel(
      appliedRelay({
        stoppedAt: "2026-12-28T00:00:00.000Z",
        stopIncomplete: true,
      }),
      async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("/api/cdn-endpoints")) {
          return new Response(JSON.stringify({ endpoints: [] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    );
    try {
      expect(h.container.textContent).toContain("Retry stop");
      expect(h.container.textContent).toContain("Stop did not finish");
    } finally {
      h.cleanup();
    }
  });

  test("a failed stop shows the error", async () => {
    const h = await renderStopStartPanel(appliedRelay(), async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("previewSharedChains")) {
        return new Response(JSON.stringify({ sharedChains: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (init?.method === "POST" && url.includes("/stop")) {
        return new Response(JSON.stringify({ error: "SSH failed on entry" }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/api/cdn-endpoints")) {
        return new Response(JSON.stringify({ endpoints: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    try {
      await h.clicks("Stop chain");
      await h.clickLast("Stop chain");
      await act(async () => {
        await new Promise((r) => setTimeout(r, 80));
      });
      expect(h.container.textContent).toContain("SSH failed on entry");
    } finally {
      h.cleanup();
    }
  });
});
