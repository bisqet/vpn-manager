import { describe, expect, test } from "bun:test";
import { act } from "react";
import ReactDOM from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { chainRouteLabel } from "../api/chains";
import { mockChainListItem, mockChainRelaySummary } from "../api/chains.fixtures";
import UsersPage from "./UsersPage";

function renderUsersPage(queryClient: QueryClient) {
  const router = createMemoryRouter([{ path: "/", element: <UsersPage /> }], {
    initialEntries: ["/"],
  });
  return { router, tree: <RouterProvider router={router} /> };
}

describe("UsersPage", () => {
  test("shows unprovisioned note when chain has relay but user has no subscriber", async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/users")) {
        return new Response(
          JSON.stringify({
            users: [
              {
                id: "u-3",
                name: "Carol",
                enabled: true,
                subscriptionPath: "/sub/33333333-4444-4333-8444-555555555555",
                subscriptionUrl: "https://example.com/sub/33333333-4444-4333-8444-555555555555",
                chainIds: [1],
                chains: [
                  {
                    id: 1,
                    name: "DE Frankfurt",
                    relayPairId: 10,
                    relaySubscriberId: null,
                    applyStatus: "applied",
                    protocols: [],
                  },
                ],
                createdAt: "2026-12-20 00:00:00",
                updatedAt: "2026-12-20 00:00:00",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/api/chains")) {
        return new Response(
          JSON.stringify([
            mockChainListItem({
              id: 1,
              name: "DE Frankfurt",
              vpnProfileIds: [1, 2],
              hops: [
                { id: 1, position: 0, vpnProfileId: 1, label: "entry-ru" },
                { id: 2, position: 1, vpnProfileId: 2, label: "exit-de" },
              ],
              relay: mockChainRelaySummary({ relayPairId: 10, applyStatus: "applied" }),
            }),
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("Not found", { status: 404 });
    }) as typeof fetch;

    const users = [
      {
        id: "u-3",
        name: "Carol",
        enabled: true,
        subscriptionPath: "/sub/33333333-4444-4333-8444-555555555555",
        subscriptionUrl: "https://example.com/sub/33333333-4444-4333-8444-555555555555",
        chainIds: [1],
        chains: [
          {
            id: 1,
            name: "DE Frankfurt",
            relayPairId: 10,
            relaySubscriberId: null,
            applyStatus: "applied",
            protocols: [],
          },
        ],
        createdAt: "2026-12-20 00:00:00",
        updatedAt: "2026-12-20 00:00:00",
      },
    ];
    const chains = [
      mockChainListItem({
        id: 1,
        name: "DE Frankfurt",
        vpnProfileIds: [1, 2],
        hops: [
          { id: 1, position: 0, vpnProfileId: 1, label: "entry-ru" },
          { id: 2, position: 1, vpnProfileId: 2, label: "exit-de" },
        ],
        relay: mockChainRelaySummary({ relayPairId: 10, applyStatus: "applied" }),
      }),
    ];
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    queryClient.setQueryData(["vpn-users"], { users });
    queryClient.setQueryData(["chains"], chains);
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = ReactDOM.createRoot(container);
    const { tree } = renderUsersPage(queryClient);
    await act(async () => {
      root.render(<QueryClientProvider client={queryClient}>{tree}</QueryClientProvider>);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    const editBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.trim().toLowerCase().includes("edit"),
    );
    await act(async () => {
      editBtn?.click();
    });
    expect(container.textContent).toContain("isn't provisioned yet");
    expect(container.textContent).toContain("Re-sync the user");
    root.unmount();
    document.body.removeChild(container);
    globalThis.fetch = origFetch;
  });

  test("shows subscription note when assigned chain has no relay subscriber", async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/users")) {
        return new Response(
          JSON.stringify({
            users: [
              {
                id: "u-2",
                name: "Bob",
                enabled: true,
                subscriptionPath: "/sub/22222222-3333-4333-8444-555555555555",
                subscriptionUrl: "https://example.com/sub/22222222-3333-4333-8444-555555555555",
                chainIds: [1],
                chains: [
                  {
                    id: 1,
                    name: "DE Frankfurt",
                    relayPairId: null,
                    relaySubscriberId: null,
                    applyStatus: null,
                    protocols: [],
                  },
                ],
                createdAt: "2026-12-20 00:00:00",
                updatedAt: "2026-12-20 00:00:00",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/api/chains")) {
        return new Response(
          JSON.stringify([
            mockChainListItem({
              id: 1,
              name: "DE Frankfurt",
              vpnProfileIds: [1, 2],
              hops: [
                { id: 1, position: 0, vpnProfileId: 1, label: "entry-ru" },
                { id: 2, position: 1, vpnProfileId: 2, label: "exit-de" },
              ],
            }),
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("Not found", { status: 404 });
    }) as typeof fetch;

    const chains = [
      mockChainListItem({
        id: 1,
        name: "DE Frankfurt",
        vpnProfileIds: [1, 2],
        hops: [
          { id: 1, position: 0, vpnProfileId: 1, label: "entry-ru" },
          { id: 2, position: 1, vpnProfileId: 2, label: "exit-de" },
        ],
      }),
    ];
    const users = [
      {
        id: "u-2",
        name: "Bob",
        enabled: true,
        subscriptionPath: "/sub/22222222-3333-4333-8444-555555555555",
        subscriptionUrl: "https://example.com/sub/22222222-3333-4333-8444-555555555555",
        chainIds: [1],
        chains: [
          {
            id: 1,
            name: "DE Frankfurt",
            relayPairId: null,
            relaySubscriberId: null,
            applyStatus: null,
            protocols: [],
          },
        ],
        createdAt: "2026-12-20 00:00:00",
        updatedAt: "2026-12-20 00:00:00",
      },
    ];

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    queryClient.setQueryData(["vpn-users"], { users });
    queryClient.setQueryData(["chains"], chains);
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = ReactDOM.createRoot(container);
    const { tree } = renderUsersPage(queryClient);
    await act(async () => {
      root.render(<QueryClientProvider client={queryClient}>{tree}</QueryClientProvider>);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });

    const editBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.trim().toLowerCase().includes("edit"),
    );
    await act(async () => {
      editBtn?.click();
    });

    expect(container.textContent).toContain("adds no profiles to the subscription because it has no relay");

    root.unmount();
    document.body.removeChild(container);
    globalThis.fetch = origFetch;
  });

  test("renders create user form, user list, chain access checkboxes, and copy URL button", async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/users")) {
        return new Response(
          JSON.stringify({
            users: [
              {
                id: "u-1",
                name: "Alice",
                enabled: true,
                subscriptionPath: "/sub/11111111-2222-4333-8444-555555555555",
                subscriptionUrl: "https://example.com/sub/11111111-2222-4333-8444-555555555555",
                chainIds: [1],
                chains: [
                  {
                    id: 1,
                    name: "DE Frankfurt",
                    relayPairId: 10,
                    relaySubscriberId: 100,
                    applyStatus: "applied",
                    protocols: ["Hysteria2", "TUIC", "VLESS Vision"],
                  },
                ],
                createdAt: "2026-12-20 00:00:00",
                updatedAt: "2026-12-20 00:00:00",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/api/chains")) {
        return new Response(
          JSON.stringify([
            mockChainListItem({
              id: 1,
              name: "DE Frankfurt",
              vpnProfileIds: [1, 2],
              hops: [
                { id: 1, position: 0, vpnProfileId: 1, label: "entry-ru" },
                { id: 2, position: 1, vpnProfileId: 2, label: "exit-de" },
              ],
              relay: mockChainRelaySummary({ relayPairId: 10, applyStatus: "applied" }),
            }),
            mockChainListItem({
              id: 2,
              name: "NL Amsterdam",
              vpnProfileIds: [1, 3],
              hops: [
                { id: 3, position: 0, vpnProfileId: 1, label: "entry-ru" },
                { id: 4, position: 1, vpnProfileId: 3, label: "exit-nl" },
              ],
              relay: mockChainRelaySummary({ relayPairId: 11, applyStatus: "draft" }),
            }),
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("Not found", { status: 404 });
    }) as typeof fetch;

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = ReactDOM.createRoot(container);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { tree } = renderUsersPage(queryClient);

    try {
      await act(async () => {
        root.render(<QueryClientProvider client={queryClient}>{tree}</QueryClientProvider>);
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });

      expect(container.textContent).toContain("Users");
      expect(container.textContent).toContain("Alice");
      expect(container.textContent).toContain("DE Frankfurt");
      expect(container.textContent).toContain("NL Amsterdam");
      expect(container.textContent).toContain("Copy subscription URL");
      expect(container.querySelector('input[name="userName"]')).toBeTruthy();

      const checkboxes = Array.from(container.querySelectorAll('input[type="checkbox"]')) as HTMLInputElement[];
      expect(checkboxes.length).toBe(4);
      expect(checkboxes[2]?.checked).toBe(true);
      expect(checkboxes[3]?.checked).toBe(false);
      expect(container.textContent).toContain("Save chain access");
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
      globalThis.fetch = origFetch;
    }
  });

  test("buffers chain access toggles until Save and sends only chainIds patch", async () => {
    const origFetch = globalThis.fetch;
  const patchBodies: unknown[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith("/api/users") && (!init || init.method === undefined)) {
      return new Response(
        JSON.stringify({
          users: [
            {
              id: "u-1",
              name: "Alice",
              enabled: true,
              subscriptionPath: "/sub/11111111-2222-4333-8444-555555555555",
              subscriptionUrl: "https://example.com/sub/11111111-2222-4333-8444-555555555555",
              chainIds: [1],
              chains: [],
              createdAt: "2026-12-20 00:00:00",
              updatedAt: "2026-12-20 00:00:00",
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.endsWith("/api/chains")) {
      return new Response(
        JSON.stringify([
          mockChainListItem({
            id: 1,
            name: "DE Frankfurt",
            vpnProfileIds: [1, 2],
            hops: [
              { id: 1, position: 0, vpnProfileId: 1, label: "entry-ru" },
              { id: 2, position: 1, vpnProfileId: 2, label: "exit-de" },
            ],
            relay: mockChainRelaySummary({
              relayPairId: 10,
              applyStatus: "applied",
              protocols: ["Hysteria2"],
            }),
          }),
          mockChainListItem({
            id: 2,
            name: "NL Amsterdam",
            vpnProfileIds: [1, 3],
            hops: [
              { id: 3, position: 0, vpnProfileId: 1, label: "entry-ru" },
              { id: 4, position: 1, vpnProfileId: 3, label: "exit-nl" },
            ],
            relay: mockChainRelaySummary({
              relayPairId: 11,
              applyStatus: "draft",
              protocols: ["Hysteria2"],
            }),
          }),
        ]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.includes("/api/users/u-1") && init?.method === "PATCH") {
      patchBodies.push(JSON.parse(String(init.body)));
      return new Response(
        JSON.stringify({
          user: {
            id: "u-1",
            name: "Alice",
            enabled: true,
            subscriptionPath: "/sub/11111111-2222-4333-8444-555555555555",
            subscriptionUrl: "https://example.com/sub/11111111-2222-4333-8444-555555555555",
            chainIds: [1, 2],
            chains: [],
            createdAt: "2026-12-20 00:00:00",
            updatedAt: "2026-12-21 00:00:00",
          },
          syncResults: [],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response("Not found", { status: 404 });
  }) as typeof fetch;

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = ReactDOM.createRoot(container);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { tree } = renderUsersPage(queryClient);

    try {
      await act(async () => {
        root.render(<QueryClientProvider client={queryClient}>{tree}</QueryClientProvider>);
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });

      expect(patchBodies.length).toBe(0);
      const checkboxes = Array.from(container.querySelectorAll('input[type="checkbox"]')) as HTMLInputElement[];
      const nlCheckbox = checkboxes[3];
      expect(nlCheckbox).toBeDefined();

      await act(async () => {
        nlCheckbox!.click();
      });

      expect(patchBodies.length).toBe(0);
      expect(nlCheckbox!.checked).toBe(true);
      expect(container.textContent).toContain("Unsaved changes");

      const saveBtn = Array.from(container.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("Save chain access"),
      );
      expect(saveBtn).toBeDefined();

      await act(async () => {
        saveBtn!.click();
        await new Promise((r) => setTimeout(r, 30));
      });

      expect(patchBodies.length).toBe(1);
      expect(patchBodies[0]).toEqual({ chainIds: [1, 2] });
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
      globalThis.fetch = origFetch;
    }
  });
});

test("resolvePublicSubscriptionUrl prefers configured custom subscription domain over window.location.origin", async () => {
  const { resolvePublicSubscriptionUrl } = await import("../api/users");
  expect(
    resolvePublicSubscriptionUrl({
      subscriptionPath: "/sub/tok-123",
      subscriptionUrl: "https://sub.example.test/sub/tok-123",
      subscriptionBaseConfigured: true,
    }),
  ).toBe("https://sub.example.test/sub/tok-123");
  expect(
    resolvePublicSubscriptionUrl({
      subscriptionPath: "/panel/sub/tok-123",
      subscriptionUrl: "https://fallback.example.test/panel/sub/tok-123",
      subscriptionBaseConfigured: false,
    }),
  ).toBe(`${window.location.origin}/panel/sub/tok-123`);
});

test("UsersPage renders per-user traffic stats, progress bar, online status, and Refresh stats button", async () => {
  const { formatTrafficBytes } = await import("../api/users");
  expect(formatTrafficBytes(0)).toBe("0 B");
  expect(formatTrafficBytes(1536)).toBe("1.50 KB");
  expect(formatTrafficBytes(50 * 1024 * 1024)).toBe("50.0 MB");
  expect(formatTrafficBytes(2.5 * 1024 * 1024 * 1024)).toBe("2.50 GB");

  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith("/api/users")) {
      return new Response(
        JSON.stringify({
          users: [
            {
              id: "u-stats",
              name: "Bob",
              enabled: true,
              status: "online",
              uploadBytes: 1024 * 1024 * 50,
              downloadBytes: 1024 * 1024 * 450,
              totalBytes: 1024 * 1024 * 500,
              trafficLimitBytes: 1024 * 1024 * 1024,
              trafficLimitGb: 1,
              expireAt: 1893456000,
              lastSeenAt: "2026-12-21 10:00:00",
              onlineConnections: 2,
              subscriptionPath: "/sub/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
              subscriptionUrl: "https://example.com/sub/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
              chainIds: [],
              chains: [],
              createdAt: "2026-12-20 00:00:00",
              updatedAt: "2026-12-20 00:00:00",
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.endsWith("/api/chains")) {
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("Not found", { status: 404 });
  }) as typeof fetch;

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = ReactDOM.createRoot(container);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { tree } = renderUsersPage(queryClient);

  try {
    await act(async () => {
      root.render(<QueryClientProvider client={queryClient}>{tree}</QueryClientProvider>);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(container.textContent).toContain("Refresh stats");
    expect(container.textContent).toContain("Online (2)");
    expect(container.textContent).toContain("50.0 MB");
    expect(container.textContent).toContain("450 MB");
    expect(container.textContent).toContain("49% of 1.00 GB used");
    expect(container.textContent).toContain("Reset traffic");
    expect(container.textContent).toContain("Edit");
  } finally {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    globalThis.fetch = origFetch;
  }
});

describe("chainRouteLabel", () => {
  test("formats a normal two-hop route", () => {
    expect(
      chainRouteLabel({
        hops: [
          { id: 1, position: 0, vpnProfileId: 1, label: "entry-ru" },
          { id: 2, position: 1, vpnProfileId: 2, label: "exit-de" },
        ],
      }),
    ).toBe("entry-ru → exit-de");
  });

  test("omits arrow when a hop label is missing", () => {
    expect(
      chainRouteLabel({
        hops: [{ id: 1, position: 0, vpnProfileId: 1, label: "only-hop" }],
      }),
    ).toBe("only-hop");
    expect(
      chainRouteLabel({
        hops: [
          { id: 1, position: 0, vpnProfileId: 1, label: "entry" },
          { id: 2, position: 1, vpnProfileId: 2, label: "   " },
        ],
      }),
    ).toBe("entry");
  });

  test("falls back when no usable hop labels", () => {
    expect(chainRouteLabel({ hops: [] })).toBe("No servers");
    expect(
      chainRouteLabel({
        hops: [{ id: 1, position: 0, vpnProfileId: 1, label: "" }],
      }),
    ).toBe("No servers");
  });
});
