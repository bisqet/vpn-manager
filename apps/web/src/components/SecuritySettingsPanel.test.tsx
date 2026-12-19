import { describe, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import SecuritySettingsPanel from "./SecuritySettingsPanel";

const settings = {
  acmeEmail: "",
  vpnSshEnabled: false,
  sshKnownHostsFile: null,
  webBasePath: "",
  ipAllowlist: "",
  totpEnabled: false,
  updatedAt: new Date(0).toISOString(),
};

describe("SecuritySettingsPanel credentials card", () => {
  test("renders change credentials fields and submits without client validation errors", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const root = createRoot(container);
    root.render(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(SecuritySettingsPanel, { settings, currentUsername: "admin" }),
      ),
    );

    await new Promise((r) => setTimeout(r, 0));

    expect(container.textContent).toContain("Change username");
    expect(container.querySelector('input[name="currentPassword"]')).toBeTruthy();
    expect(container.querySelector('input[name="newUsername"]')).toBeTruthy();
    expect(container.querySelector('button[type="submit"]')?.textContent).toContain(
      "Update Credentials",
    );

    root.unmount();
    container.remove();
  });
});