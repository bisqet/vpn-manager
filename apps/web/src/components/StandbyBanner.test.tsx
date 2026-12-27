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
    let promoteTerminal = false;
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
              steps: [{ step: "stamp_owner", status: "running", detail: "Stamping owner", durationMs: 0 }],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        promoteTerminal = true;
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
          activeJob: promoteTerminal
            ? null
            : { id: "job-active-promote", kind: "promote" as const },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(panelTransferStatusQueryKey, {
      ...baseStatus,
      activeJob: { id: "job-active-promote", kind: "promote" },
    });
    ({ container, root } = renderBanner(queryClient));

    for (let i = 0; i < 12; i++) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 400));
      });
      if (container!.textContent?.includes("Panel promoted to primary")) break;
    }
    expect(container!.textContent).toContain("Panel promoted to primary");
  });

  test("does not show promote UI for non-promote active jobs on primary", () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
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

  test("failed last promote on standby still shows Promote button", () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(panelTransferStatusQueryKey, {
      ...baseStatus,
      lastPromote: {
        at: new Date().toISOString(),
        jobId: "job-last-fail",
        durationMs: 10,
        steps: [],
        panelInstanceId: "i1",
        panelEpoch: 2,
        status: "fail" as const,
        result: { error: "ssh failed" },
      },
    });
    ({ container, root } = renderBanner(queryClient));
    expect(container!.textContent).toContain("Promotion failed");
    expect(container!.textContent).toContain("Promote to Primary");
  });

  test("dismiss calls server and hides banner after status refresh", async () => {
    let dismissed = false;
    globalThis.fetch = (async (input, init) => {
      const url = String(input);
      if (url.includes("/last-promote/dismiss") && init?.method === "POST") {
        dismissed = true;
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/panel-transfer/status")) {
        return new Response(
          JSON.stringify({
            ...baseStatus,
            role: "primary",
            standbySourceUrl: null,
            lastPromote: dismissed
              ? null
              : {
                  at: new Date().toISOString(),
                  jobId: "job-last-ok",
                  durationMs: 1200,
                  steps: [],
                  panelInstanceId: "i1",
                  panelEpoch: 2,
                  status: "ok",
                  result: { warnings: ["leftover tunnel warning"] },
                },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("{}", { status: 404 });
    }) as typeof fetch;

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
        panelInstanceId: "i1",
        panelEpoch: 2,
        status: "ok",
        result: { warnings: ["leftover tunnel warning"] },
      },
    });
    ({ container, root } = renderBanner(queryClient));
    expect(container!.textContent).toContain("leftover tunnel warning");

    const dismiss = Array.from(container!.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Dismiss"),
    );
    await act(async () => {
      dismiss!.click();
    });
    for (let i = 0; i < 5; i++) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 100));
      });
      if (!container!.querySelector(".vm-standby-banner")) break;
    }
    expect(dismissed).toBe(true);
    expect(container!.querySelector(".vm-standby-banner")).toBeNull();
  });
});