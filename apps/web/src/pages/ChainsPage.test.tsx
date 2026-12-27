import { afterEach, describe, expect, it } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { chainsQueryKey } from "../api/chains";
import { mockChainListItem, mockChainRelaySummary } from "../api/chains.fixtures";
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

describe("ChainsPage editor draft stability", () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;
  const origFetch = globalThis.fetch;
  const origResizeObserver = globalThis.ResizeObserver;

  class MockResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }

  const protocolCatalog = {
    profiles: [
      { kind: "hy2", key: "hy2", label: "Hysteria2", transport: "udp", defaultPorts: [443], role: "exit", chains: [], health: { probeOk24h: 0, probeFail24h: 0, availabilityPct24h: null, lastProbeAt: null } },
      { kind: "tuic", key: "tuic", label: "TUIC", transport: "udp", defaultPorts: [443], role: "exit", chains: [], health: { probeOk24h: 0, probeFail24h: 0, availabilityPct24h: null, lastProbeAt: null } },
    ],
    collectedAt: "2026-12-27T00:00:00.000Z",
  };

  function makeTwoHopChain(
    overrides: Partial<{ id: number; name: string; enabledRelayProfileKinds: string[] | null }> = {},
  ) {
    return mockChainListItem({
      id: overrides.id ?? 7,
      name: overrides.name ?? "RU -> DE",
      enabledRelayProfileKinds: overrides.enabledRelayProfileKinds ?? null,
      hops: [
        { id: 10, position: 0, vpnProfileId: 1, label: "RU Entry" },
        { id: 11, position: 1, vpnProfileId: 2, label: "DE Exit" },
      ],
      relay: mockChainRelaySummary({ relayPairId: 1, applyStatus: "applied" }),
    });
  }

  function setInputValue(input: HTMLInputElement, value: string) {
    const prototype = Object.getPrototypeOf(input) as HTMLInputElement;
    const descriptor = Object.getOwnPropertyDescriptor(prototype, "value");
    descriptor?.set?.call(input, value);
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
    input.dispatchEvent(new window.Event("change", { bubbles: true }));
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

  function mountWithChains(chains: ReturnType<typeof makeTwoHopChain>[], queryClient: QueryClient) {
    const profiles = [
      {
        id: 1,
        label: "RU Entry",
        host: "198.51.100.10",
        sshPort: 22,
        sshUser: "root",
        serverStatus: "online",
        serverStatusError: null,
        serverStatusCheckedAt: "2026-12-21T10:00:00.000Z",
        serverLatencyMs: 25,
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
        serverStatusError: null,
        serverStatusCheckedAt: "2026-12-21T10:00:00.000Z",
        serverLatencyMs: 40,
        createdAt: "2026-12-21T09:00:00.000Z",
        updatedAt: "2026-12-21T09:00:00.000Z",
      },
    ];

    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/routing/")) {
        return new Response(
          JSON.stringify({ id: 1, name: "hop", chainHopId: 10, defaultAction: "direct", rules: [] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/api/protocol-profiles")) {
        return new Response(JSON.stringify(protocolCatalog), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/api/profiles")) {
        return new Response(JSON.stringify(profiles), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/api/cdn-endpoints")) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/api/chains")) {
        return new Response(JSON.stringify(chains), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("Not found", { status: 404 });
    }) as typeof fetch;

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient.setQueryData(["profiles"], profiles);
    queryClient.setQueryData(chainsQueryKey, chains);
    queryClient.setQueryData(["protocol-profiles"], protocolCatalog);
  }

  it("keeps unsaved name edits when chains refetch", async () => {
    const chains = [makeTwoHopChain()];
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    mountWithChains(chains, queryClient);

    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter><ChainsPage /></MemoryRouter>
        </QueryClientProvider>,
      );
    });

    const editBtn = Array.from(container!.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Edit",
    );
    await act(async () => {
      editBtn!.click();
    });

    const nameInput = container!.querySelector('label input') as HTMLInputElement;
    expect(nameInput).toBeDefined();

    await act(async () => {
      setInputValue(nameInput, "Edited name");
    });

    await act(async () => {
      queryClient.setQueryData(chainsQueryKey, [makeTwoHopChain({ name: "Server renamed" })]);
    });

    expect((container!.querySelector("label input") as HTMLInputElement).value).toBe("Edited name");
  });

  it("checks protocol kinds for auto-selected chain", async () => {
    const chains = [makeTwoHopChain()];
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    mountWithChains(chains, queryClient);

    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter><ChainsPage /></MemoryRouter>
        </QueryClientProvider>,
      );
    });

    const editBtn = Array.from(container!.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Edit",
    );
    await act(async () => {
      editBtn!.click();
    });

  const checkboxes = Array.from(container!.querySelectorAll('input[type="checkbox"]')).filter(
      (el) => el.closest("label")?.textContent?.includes("Hysteria2") || el.closest("label")?.textContent?.includes("TUIC"),
    ) as HTMLInputElement[];
    expect(checkboxes.length).toBeGreaterThanOrEqual(2);
    expect(checkboxes.every((box) => box.checked)).toBe(true);
  });

  it("resets protocol kinds to full catalog when starting a new chain after a subset edit", async () => {
    const chains = [makeTwoHopChain({ enabledRelayProfileKinds: ["hy2"] })];
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    mountWithChains(chains, queryClient);

    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter><ChainsPage /></MemoryRouter>
        </QueryClientProvider>,
      );
    });

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const editBtn = Array.from(container!.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Edit",
    );
    await act(async () => {
      editBtn!.click();
    });

    const protocolCheckboxes = () =>
      Array.from(container!.querySelectorAll('input[type="checkbox"]')).filter(
        (el) =>
          el.closest("label")?.textContent?.includes("Hysteria2") ||
          el.closest("label")?.textContent?.includes("TUIC"),
      ) as HTMLInputElement[];

    expect(protocolCheckboxes().length).toBeGreaterThanOrEqual(2);
    expect(protocolCheckboxes().filter((box) => box.checked).length).toBe(1);

    const newChainBtn = Array.from(container!.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "New chain",
    );
    expect(newChainBtn).toBeDefined();
    await act(async () => {
      newChainBtn!.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    });

    expect(protocolCheckboxes().every((box) => box.checked)).toBe(true);
  });

  it("reset editor in edit mode restores saved values without leaving the chain", async () => {
    const chains = [makeTwoHopChain()];
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    mountWithChains(chains, queryClient);

    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter><ChainsPage /></MemoryRouter>
        </QueryClientProvider>,
      );
    });

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const editBtn = Array.from(container!.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Edit",
    );
    await act(async () => {
      editBtn!.click();
    });

    const nameInput = container!.querySelector('label input') as HTMLInputElement;
    expect(nameInput?.value).toBe("RU -> DE");

    await act(async () => {
      setInputValue(nameInput, "Temporary edit");
    });
    expect(nameInput.value).toBe("Temporary edit");

    const resetBtn = Array.from(container!.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Reset editor",
    );
    expect(resetBtn).toBeDefined();
    await act(async () => {
      resetBtn!.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    });

    expect((container!.querySelector("label input") as HTMLInputElement).value).toBe("RU -> DE");
    expect(
      Array.from(container!.querySelectorAll("button")).some((b) => b.textContent?.trim() === "Save changes"),
    ).toBe(true);
  });
});

describe("ChainsPage chain view mode", () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;
  const origFetch = globalThis.fetch;
  const origResizeObserver = globalThis.ResizeObserver;

  class MockResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }

  const protocolCatalog = {
    profiles: [
      { kind: "hy2", key: "hy2", label: "Hysteria2", transport: "udp", defaultPorts: [443], role: "exit", chains: [], health: { probeOk24h: 0, probeFail24h: 0, availabilityPct24h: null, lastProbeAt: null } },
    ],
    collectedAt: "2026-12-27T00:00:00.000Z",
  };

  function makeTwoHopChain(
    overrides: Partial<{ id: number; name: string }> = {},
  ) {
    return mockChainListItem({
      id: overrides.id ?? 7,
      name: overrides.name ?? "RU -> DE",
      hops: [
        { id: 10, position: 0, vpnProfileId: 1, label: "RU Entry" },
        { id: 11, position: 1, vpnProfileId: 2, label: "DE Exit" },
      ],
      relay: mockChainRelaySummary({ relayPairId: 1, applyStatus: "applied" }),
    });
  }

  function makeSecondChain() {
    return mockChainListItem({
      id: 9,
      name: "Second chain",
      hops: [
        { id: 20, position: 0, vpnProfileId: 1, label: "RU Entry" },
        { id: 21, position: 1, vpnProfileId: 2, label: "DE Exit" },
      ],
      relay: mockChainRelaySummary({ relayPairId: 2, applyStatus: "applied" }),
    });
  }

  function makeNoRelayChain() {
    return mockChainListItem({
      id: 8,
      name: "Legacy chain",
      hops: [
        { id: 30, position: 0, vpnProfileId: 1, label: "RU Entry" },
        { id: 31, position: 1, vpnProfileId: 2, label: "DE Exit" },
      ],
    });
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

  function mountPage(
    chains: ReturnType<typeof makeTwoHopChain>[],
    initialEntry = "/chains",
    options?: { mutableChains?: ReturnType<typeof makeTwoHopChain>[] },
  ) {
    const chainsState = options?.mutableChains ?? chains;
    const profiles = [
      {
        id: 1,
        label: "RU Entry",
        host: "198.51.100.10",
        sshPort: 22,
        sshUser: "root",
        serverStatus: "online",
        serverStatusError: null,
        serverStatusCheckedAt: "2026-12-21T10:00:00.000Z",
        serverLatencyMs: 25,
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
        serverStatusError: null,
        serverStatusCheckedAt: "2026-12-21T10:00:00.000Z",
        serverLatencyMs: 40,
        createdAt: "2026-12-21T09:00:00.000Z",
        updatedAt: "2026-12-21T09:00:00.000Z",
      },
    ];

    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/generate-profile") && init?.method === "POST") {
        return new Response(
          JSON.stringify({
            vlessShareLink: "vless://example",
            subscriptionUrl: "https://example.com/sub",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/api/chains/9") && init?.method === "PATCH") {
        const body = JSON.parse(String(init.body)) as { name: string };
        const updated = { ...makeSecondChain(), name: body.name };
        const index = chainsState.findIndex((chain) => chain.id === 9);
        if (index >= 0) {
          chainsState[index] = updated;
        }
        return new Response(JSON.stringify(updated), {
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
      if (url.endsWith("/api/protocol-profiles")) {
        return new Response(JSON.stringify(protocolCatalog), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/api/profiles")) {
        return new Response(JSON.stringify(profiles), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/api/cdn-endpoints")) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/api/users")) {
        return new Response(JSON.stringify({ users: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/api/observability/")) {
        return new Response(
          JSON.stringify({
            relayPairId: 1,
            profiles: [],
            collectedAt: new Date().toISOString(),
            chainId: 7,
            hopCount: 2,
            segments: [],
            rollup: { pct24h: null, segmentCount: 0, unhealthySegments: 0 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/api/chains")) {
        return new Response(JSON.stringify(chainsState), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("Not found", { status: 404 });
    }) as typeof fetch;

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    queryClient.setQueryData(["profiles"], profiles);
    queryClient.setQueryData(chainsQueryKey, chainsState);
    queryClient.setQueryData(["protocol-profiles"], protocolCatalog);
    return queryClient;
  }

  async function renderChains(initialEntry: string, chains: ReturnType<typeof makeTwoHopChain>[]) {
    const queryClient = mountPage(chains, initialEntry);
    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={[initialEntry]}>
            <ChainsPage />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    return queryClient;
  }

  function chainCard(name: string) {
    return Array.from(container!.querySelectorAll("article.vm-chain-rail-card")).find((card) =>
      card.textContent?.includes(name),
    );
  }

  function chainDetailsTitle() {
    return container!.querySelector('[data-testid="chain-details-heading"]');
  }

  function chainNameButton(card: Element) {
    return card.querySelector(".vm-chain-card-name-btn") as HTMLButtonElement;
  }

  async function keyActivate(element: HTMLElement, key: "Enter" | " ") {
    await act(async () => {
      element.focus();
      element.dispatchEvent(
        new window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
      );
      if (element.tagName === "BUTTON" && (key === "Enter" || key === " ")) {
        element.click();
      }
    });
  }

  it("opens the first chain in view mode on load", async () => {
    await renderChains("/chains", [makeTwoHopChain()]);
    expect(container!.textContent).toContain("Chain details");
    expect(container!.textContent).not.toContain("Edit chain");
  });

  it("selects a chain when the card body is clicked", async () => {
    await renderChains("/chains", [makeTwoHopChain(), makeSecondChain()]);
    const second = chainCard("Second chain");
    expect(second).toBeDefined();
    await act(async () => {
      second!.click();
    });
    expect(container!.textContent).toContain("Second chain");
    expect(chainDetailsTitle()?.textContent).toBe("Second chain");
  });

  it("opens view mode from the chain name button with keyboard", async () => {
    await renderChains("/chains", [makeTwoHopChain(), makeSecondChain()]);
    const nameBtn = chainNameButton(chainCard("Second chain")!);
    nameBtn.focus();
    await keyActivate(nameBtn, "Enter");
    expect(chainDetailsTitle()?.textContent).toBe("Second chain");
  });

  it("activates Edit with keyboard without opening view mode", async () => {
    await renderChains("/chains", [makeTwoHopChain(), makeSecondChain()]);
    const secondCard = chainCard("Second chain")!;
    const editBtn = Array.from(secondCard.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Edit",
    ) as HTMLButtonElement;
    editBtn.focus();
    await keyActivate(editBtn, "Enter");
    expect(container!.textContent).toContain("Edit chain");
    expect(container!.textContent).not.toContain("Chain details");
  });

  it("activates Delete with keyboard without opening view mode", async () => {
    await renderChains("/chains", [makeTwoHopChain(), makeSecondChain()]);
    const firstCard = chainCard("RU -> DE")!;
    const deleteBtn = Array.from(firstCard.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Delete",
    ) as HTMLButtonElement;
    deleteBtn.focus();
    await keyActivate(deleteBtn, " ");
    expect(container!.querySelector('[role="dialog"]')).not.toBeNull();
    expect(container!.textContent).toContain("Chain details");
  });

  it("activates Generate profile with keyboard without opening view mode", async () => {
    await renderChains("/chains", [makeTwoHopChain(), makeNoRelayChain()]);
    const legacyCard = chainCard("Legacy chain")!;
    const generateBtn = Array.from(legacyCard.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Generate profile",
    ) as HTMLButtonElement;
    generateBtn.focus();
    await keyActivate(generateBtn, "Enter");
    expect(legacyCard.querySelector('[role="dialog"]')).toBeNull();
    expect(container!.textContent).toContain("Chain details");
    expect(container!.textContent).toContain("RU -> DE");
  });

  it("ignores card background clicks while editing the same chain", async () => {
    await renderChains("/chains", [makeTwoHopChain()]);
    const card = chainCard("RU -> DE")!;
    const editBtn = Array.from(card.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Edit",
    );
    await act(async () => {
      editBtn!.click();
    });
    const nameInput = container!.querySelector("label input") as HTMLInputElement;
    const prototype = Object.getPrototypeOf(nameInput) as HTMLInputElement;
    const descriptor = Object.getOwnPropertyDescriptor(prototype, "value");
    await act(async () => {
      descriptor?.set?.call(nameInput, "Unsaved");
      nameInput.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    await act(async () => {
      card.click();
    });
    expect(container!.textContent).toContain("Edit chain");
    expect((container!.querySelector("label input") as HTMLInputElement).value).toBe("Unsaved");
  });

  it("clears relay panel draft fields when switching chains", async () => {
    await renderChains("/chains", [makeTwoHopChain(), makeSecondChain()]);
    const newUserInputs = () =>
      Array.from(
        container!.querySelectorAll<HTMLInputElement>(
          'input[placeholder="New user name (e.g. phone, laptop)"]',
        ),
      );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(newUserInputs().length).toBeGreaterThan(0);
    const prototype = Object.getPrototypeOf(newUserInputs()[0]) as HTMLInputElement;
    const descriptor = Object.getOwnPropertyDescriptor(prototype, "value");
    await act(async () => {
      descriptor?.set?.call(newUserInputs()[0], "phone-draft");
      newUserInputs()[0].dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    expect(newUserInputs()[0].value).toBe("phone-draft");
    await act(async () => {
      chainCard("Second chain")!.click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(newUserInputs()[0].value).toBe("");
  });

  it("does not switch to view when action buttons are clicked", async () => {
    await renderChains("/chains", [makeTwoHopChain(), makeSecondChain()]);
    const secondCard = chainCard("Second chain")!;
    const editBtn = Array.from(secondCard.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Edit",
    );
    await act(async () => {
      editBtn!.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    });
    expect(container!.textContent).toContain("Edit chain");
    expect(container!.textContent).not.toContain("Chain details");
  });

  it("returns to view mode after saving edits", async () => {
    const chains = [makeTwoHopChain(), makeSecondChain()];
    const mutableChains = [...chains];
    const queryClient = mountPage(chains, "/chains", { mutableChains });
    await act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/chains"]}>
            <ChainsPage />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const secondCard = chainCard("Second chain")!;
    const editBtn = Array.from(secondCard.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Edit",
    );
    await act(async () => {
      editBtn!.click();
    });

    const nameInput = container!.querySelector("label input") as HTMLInputElement;
    const prototype = Object.getPrototypeOf(nameInput) as HTMLInputElement;
    const descriptor = Object.getOwnPropertyDescriptor(prototype, "value");
    await act(async () => {
      descriptor?.set?.call(nameInput, "Saved name");
      nameInput.dispatchEvent(new window.Event("input", { bubbles: true }));
    });

    const saveBtn = Array.from(container!.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Save changes",
    );
    await act(async () => {
      saveBtn!.click();
    });

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(container!.textContent).toContain("Chain details");
    expect(container!.textContent).not.toContain("Edit chain");
    expect(container!.textContent).toContain("Saved name");
  });
});
