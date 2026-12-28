import { describe, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import PanelTransferSection from "./PanelTransferSection";
import {
  canExecutePanelTransfer,
  getTransferDisabledReason,
  panelTransferExecuteButtonLabel,
  panelTransferPreflightButtonLabel,
} from "./panelTransferUi";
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

const statusPayload = {
  instanceId: "11111111-2222-3333-4444-555555555555",
  role: "primary",
  epoch: 1,
  standbySourceUrl: null,
  lastFencedAt: null,
  lastFencedReason: null,
  lastTransfer: null,
  standbyMirror: null,
  standbyMirrors: [],
  autoStandbyOnNewServer: false,
  autoStandby: { activeProfileId: null, pendingProfileIds: [], recentResults: [] },
};

function mockFetch() {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.includes("panel-transfer/status")) {
      return new Response(JSON.stringify(statusPayload), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.includes("/api/profiles") || url.endsWith("/profiles")) {
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}

async function renderSection() {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  document.body.appendChild(container);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const root: Root = createRoot(container);
  await act(async () => {
    root.render(
      createElement(QueryClientProvider, { client: queryClient }, createElement(PanelTransferSection)),
    );
    await new Promise((r) => setTimeout(r, 0));
  });
  return { container, root };
}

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

describe("panel transfer UI helpers", () => {
  test("loading labels for panel transfer actions", () => {
    expect(panelTransferPreflightButtonLabel(false)).toBe("Run preflight check");
    expect(panelTransferPreflightButtonLabel(true)).toBe("Running preflight…");
    expect(panelTransferExecuteButtonLabel(false)).toBe("Transfer panel");
    expect(panelTransferExecuteButtonLabel(true)).toBe("Transferring…");
  });

  test("transfer disabled hint until preflight succeeds", () => {
    expect(
      getTransferDisabledReason({
        preflight: null,
        conflictAck: false,
        targetProfileId: 1,
        isStandby: false,
      }),
    ).toBe("Run a successful preflight check before transferring.");
    expect(
      getTransferDisabledReason({
        preflight: conflictPreflight,
        conflictAck: true,
        targetProfileId: 1,
        isStandby: false,
      }),
    ).toBeNull();
  });
});

describe("PanelTransferSection", () => {
  test("renders transfer controls with disabled transfer and visible hints", async () => {
    mockFetch();
    const { container, root } = await renderSection();

    expect(container.textContent).toContain("Panel transfer");
    expect(container.textContent).toContain("Run preflight check");
    expect(container.textContent).toContain("Hot-Standby Mirror");
    expect(container.textContent).toContain("Select a server first");

    const transferBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Transfer panel"),
    );
    expect(transferBtn?.disabled).toBe(true);
    expect(transferBtn?.style.opacity).toBe("0.45");
    expect(transferBtn?.style.cursor).toBe("not-allowed");

    const preflightBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Run preflight check"),
    );
    expect(preflightBtn?.disabled).toBe(true);
    expect(preflightBtn?.style.opacity).toBe("0.45");

    await act(async () => root.unmount());
    container.remove();
    globalThis.fetch = originalFetch;
  });
});