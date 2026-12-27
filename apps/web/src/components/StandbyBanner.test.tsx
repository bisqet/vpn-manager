import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import StandbyBanner from "./StandbyBanner";
import { panelTransferStatusQueryKey } from "../api/panelTransfer";

const baseStatus = {
  instanceId: "i1",
  role: "standby" as const,
  epoch: 2,
  standbySourceUrl: "https://primary.example.test/",
  lastFencedAt: null,
  lastFencedReason: null,
  lastTransfer: null,
  lastPromote: null,
  activeJob: null,
  standbyMirror: null,
};

function renderBanner(queryClient: QueryClient) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      createElement(QueryClientProvider, { client: queryClient }, createElement(StandbyBanner)),
    );
  });
  return { container, root };
}

describe("StandbyBanner", () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    localStorage.clear();
  });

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

  test("renders standby headline and banner class", () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(panelTransferStatusQueryKey, baseStatus);
    ({ container, root } = renderBanner(queryClient));
    expect(container!.textContent).toContain("Read-only standby panel");
    expect(container!.querySelector(".vm-standby-banner")).toBeTruthy();
  });

  test("shows running promote step while job is still in progress", async () => {
    let jobPolls = 0;
    globalThis.fetch = (async (input, init) => {
      const url = String(input);
      if (url.includes("/panel-transfer/promote") && init?.method === "POST") {
        return new Response(JSON.stringify({ jobId: "job-promote-1", status: "running" }), {
          status: 202,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/jobs/job-promote-1")) {
        jobPolls += 1;
        if (jobPolls < 3) {
          return new Response(
            JSON.stringify({
              id: "job-promote-1",
              kind: "promote",
              status: "running",
              startedAt: new Date().toISOString(),
              steps: [
                {
                  step: "resolve_identity",
                  status: "running",
                  detail: "Resolving local panel identity",
                  durationMs: 0,
                  at: new Date().toISOString(),
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            id: "job-promote-1",
            kind: "promote",
            status: "ok",
            startedAt: new Date().toISOString(),
            finishedAt: new Date().toISOString(),
            steps: [],
            result: {},
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify(baseStatus), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(panelTransferStatusQueryKey, baseStatus);
    ({ container, root } = renderBanner(queryClient));

    const promoteBtn = Array.from(container!.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Promote to Primary"),
    );
    expect(promoteBtn).toBeDefined();
    await act(async () => {
      promoteBtn!.click();
    });
    const confirmBtn = Array.from(container!.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Confirm promote"),
    );
    await act(async () => {
      confirmBtn!.click();
    });

    for (let i = 0; i < 8; i++) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 200));
      });
      if (container!.textContent?.includes("resolve identity")) break;
    }
    expect(container!.textContent).toContain("Promoting to primary");
    expect(container!.textContent?.toLowerCase()).toContain("resolve identity");
  });

  test("resumes polling after reload until terminal promote result", async () => {
    let jobPolls = 0;
    globalThis.fetch = (async (input) => {
      const url = String(input);
      if (url.includes("/jobs/job-active-promote")) {
        jobPolls += 1;
        if (jobPolls < 2) {
          return new Response(
            JSON.stringify({
              id: "job-active-promote",
              kind: "promote",
              status: "running",
              startedAt: new Date().toISOString(),
              steps: [
                {
                  step: "stamp_owner",
                  status: "running",
                  detail: "Stamping owner",
                  durationMs: 0,
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            id: "job-active-promote",
            kind: "promote",
            status: "ok",
            startedAt: new Date().toISOString(),
            finishedAt: new Date().toISOString(),
            steps: [],
            result: { warnings: ["dns propagation may lag"] },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          ...baseStatus,
          activeJob: { id: "job-active-promote", kind: "promote" },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(panelTransferStatusQueryKey, {
      ...baseStatus,
      activeJob: { id: "job-active-promote", kind: "promote" },
    });
    ({ container, root } = renderBanner(queryClient));

    expect(container!.textContent).toContain("Promoting to primary");

    for (let i = 0; i < 12; i++) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 400));
      });
      if (container!.textContent?.includes("Panel promoted to primary")) break;
    }
    expect(container!.textContent).toContain("Panel promoted to primary");
    expect(container!.textContent).toContain("dns propagation may lag");
  });

  test("does not show promote UI for non-promote active jobs on primary", () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(panelTransferStatusQueryKey, {
      ...baseStatus,
      role: "primary",
      standbySourceUrl: null,
      activeJob: { id: "job-transfer", kind: "transfer" },
    });
    ({ container, root } = renderBanner(queryClient));
    expect(container!.textContent ?? "").not.toContain("Promoting to primary");
    expect(container!.querySelector(".vm-standby-banner")).toBeNull();
  });

  test("shows last promote result until dismissed", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(panelTransferStatusQueryKey, {
      ...baseStatus,
      role: "primary",
      standbySourceUrl: null,
      lastPromote: {
        at: new Date().toISOString(),
        jobId: "job-last-ok",
        durationMs: 1200,
        steps: [],
        result: { warnings: ["leftover tunnel warning"] },
      },
    });
    ({ container, root } = renderBanner(queryClient));
    expect(container!.textContent).toContain("Panel promoted to primary");
    expect(container!.textContent).toContain("leftover tunnel warning");

    const dismiss = Array.from(container!.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Dismiss"),
    );
    await act(async () => {
      dismiss!.click();
    });
    expect(container!.querySelector(".vm-standby-banner")).toBeNull();
    expect(localStorage.getItem("vpn-manager-dismissed-last-promote-job-id")).toBe("job-last-ok");
  });
});