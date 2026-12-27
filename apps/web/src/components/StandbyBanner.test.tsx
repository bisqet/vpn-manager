import { describe, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { act } from "react";
import StandbyBanner from "./StandbyBanner";

describe("StandbyBanner", () => {
  test("renders standby headline and banner class", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(["panel-transfer", "status"], {
      instanceId: "i1",
      role: "standby",
      epoch: 2,
      standbySourceUrl: null,
      lastFencedAt: null,
      lastFencedReason: null,
      lastTransfer: null,
      lastPromote: null,
      activeJob: null,
      standbyMirror: null,
    });

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(StandbyBanner),
        ),
      );
    });
    expect(container.textContent).toContain("Read-only standby panel");
    expect(container.querySelector(".vm-standby-banner")).toBeTruthy();
    root.unmount();
    container.remove();
  });
});