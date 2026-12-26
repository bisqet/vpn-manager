import { describe, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import PanelTransferSection from "./PanelTransferSection";
import { canExecutePanelTransfer } from "./panelTransferUi";
import type { PanelTransferPreflight } from "../api/panelTransfer";

const originalFetch = globalThis.fetch;

const conflictPreflight: PanelTransferPreflight = {
  ok: true,
  checks: [{ id: "ssh", label: "SSH", status: "ok", detail: "ok" }],
  existingPanel: {
    detected: true,
    serviceActive: true,
    sqlitePresent: true,
    optDirPresent: false,
    remoteInstanceId: "old",
    remoteRole: "primary",
    remoteEpoch: 2,
  },
  recommendedPanelUrl: "https://198-51-100-10.sslip.io:2053/",
  targetHost: "198-51-100-10.sslip.io",
  targetPanelPort: 2053,
  missingTools: [],
  warnings: [],
  dnsReminders: [],
};

describe("canExecutePanelTransfer", () => {
  test("requires conflict acknowledgment when existing panel detected", () => {
    expect(
      canExecutePanelTransfer({
        preflight: conflictPreflight,
        conflictAck: false,
        targetProfileId: 1,
        isStandby: false,
      }),
    ).toBe(false);
    expect(
      canExecutePanelTransfer({
        preflight: conflictPreflight,
        conflictAck: true,
        targetProfileId: 1,
        isStandby: false,
      }),
    ).toBe(true);
  });
});

describe("PanelTransferSection", () => {
  test("renders transfer controls", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("panel-transfer/status")) {
        return new Response(
          JSON.stringify({
            instanceId: "11111111-2222-3333-4444-555555555555",
            role: "primary",
            epoch: 1,
            standbySourceUrl: null,
            lastFencedAt: null,
            lastFencedReason: null,
            lastTransfer: null,
            standbyMirror: null,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/api/profiles") || url.endsWith("/profiles")) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const container = document.createElement("div");
    document.body.appendChild(container);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let root: Root | null = createRoot(container);

    await act(async () => {
      root!.render(
        createElement(QueryClientProvider, { client: queryClient }, createElement(PanelTransferSection)),
      );
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(container.textContent).toContain("Panel transfer");
    expect(container.textContent).toContain("Run preflight check");
    expect(container.textContent).toContain("Hot-Standby Mirror");
    const transferBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Transfer panel"),
    );
    expect(transferBtn?.disabled).toBe(true);

    await act(async () => {
      root?.unmount();
    });
    container.remove();
    globalThis.fetch = originalFetch;
  });
});