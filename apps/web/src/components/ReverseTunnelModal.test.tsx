import { afterEach, describe, expect, it } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ReverseTunnelModal } from "./ReverseTunnelModal";

describe("ReverseTunnelModal", () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;
  const origFetch = globalThis.fetch;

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

  it("renders both VLESS-Reality and CDN modes with step-by-step instructions and generates command", async () => {
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      calls.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : undefined });

      if (method === "GET" && url.endsWith("/api/profiles/2/mgmt-tunnel")) {
        return new Response(
          JSON.stringify({
            profile: { id: 2, label: "DE Exit", host: "198.51.100.20", sshPort: 22 },
            tunnel: null,
            panelDefaults: {
              panelHost: "panel.example.test",
              realityPort: 24443,
              realitySni: "www.microsoft.com",
              realityPublicKey: "pubkey123",
              realityShortId: "a1b2c3d4",
              cdnOriginPort: 24444,
              cdnPath: "/f00dcafebabe0000f00dcafebabe0000",
            },
            nginxSnippet:
              "location /f00dcafebabe0000f00dcafebabe0000 { proxy_pass http://127.0.0.1:24444; }",
            cdnEndpoints: [],
            cdnOriginWarning: null,
            uninstallCommand: "sudo systemctl disable --now vpn-manager-mgmt-bridge.service",
            setupGuide: {
              targetServerLabel: "DE Exit",
              targetServerHost: "198.51.100.20",
              targetServerSshPort: 22,
              panelPublicHost: "panel.example.test",
              bridgeSystemdUnit: "vpn-manager-mgmt-bridge.service",
              portalSystemdUnit: "vpn-manager-mgmt-portal.service",
              vlessReality: { portalTcpPort: 24443, targetSni: "www.microsoft.com" },
              cdn: {
                deliveryDomain: null,
                originHost: "panel.example.test",
                originHttpsPort: 443,
                webSocketPath: "/mgmt-tunnel",
                hostHeader: null,
                panelLoopbackOriginPort: 24444,
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (method === "POST" && url.endsWith("/api/profiles/2/mgmt-tunnel")) {
        return new Response(
          JSON.stringify({
            tunnel: {
              profileId: 2,
              mode: "vless-reality",
              enabled: true,
              localPort: 22100,
              reverseDomain: "srv-2.mgmt.internal",
              panelHost: "panel.example.test",
              realityPort: 24443,
              realitySni: "www.microsoft.com",
              cdnDomain: null,
              cdnPath: null,
              cdnOriginPort: null,
            },
            bootstrapToken: "tok_test_123",
            bootstrapUrl: "https://panel.example.test/api/mgmt-tunnel/bootstrap/tok_test_123",
            bootstrapCommand:
              'curl -fsSL "https://panel.example.test/api/mgmt-tunnel/bootstrap/tok_test_123" | sudo bash',
            inlineScript: "#!/usr/bin/env bash\nset -euo pipefail\necho bootstrap",
            inlineCommand:
              "sudo bash <<'VPN_MANAGER_MGMT_INLINE_SCRIPT_EOF'\n#!/usr/bin/env bash\nset -euo pipefail\necho bootstrap\nVPN_MANAGER_MGMT_INLINE_SCRIPT_EOF",
            bootstrapExpiresAt: "2026-12-21T16:15:00.000Z",
            nginxSnippet: null,
            uninstallCommand: "sudo systemctl disable --now vpn-manager-mgmt-bridge.service",
            setupGuide: {
              targetServerLabel: "DE Exit",
              targetServerHost: "198.51.100.20",
              targetServerSshPort: 22,
              panelPublicHost: "panel.example.test",
              bridgeSystemdUnit: "vpn-manager-mgmt-bridge.service",
              portalSystemdUnit: "vpn-manager-mgmt-portal.service",
              vlessReality: { portalTcpPort: 24443, targetSni: "www.microsoft.com" },
              cdn: {
                deliveryDomain: null,
                originHost: "panel.example.test",
                originHttpsPort: 443,
                webSocketPath: "/mgmt-tunnel",
                hostHeader: null,
                panelLoopbackOriginPort: 24444,
              },
            },
            nginxConfigured: false,
            portalApply: { applied: true, activeTunnels: 1 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      return new Response("{}", { status: 404 });
    }) as typeof fetch;

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <ReverseTunnelModal
          profile={{
            id: 2,
            label: "DE Exit",
            host: "198.51.100.20",
            sshPort: 22,
            serverStatusError: "SSH connection timed out after 6000ms",
          }}
          triggeredByFailure
          onClose={() => {}}
          onTunnelChanged={() => {}}
          onTestConnection={async () => ({
            reachable: true,
            latencyMs: 145,
            transport: "vless-reality",
          })}
        />,
      );
      await new Promise((r) => setTimeout(r, 20));
    });

    const text = container.textContent ?? "";
    expect(text).toContain("Direct SSH to DE Exit failed");
    expect(text).toContain("1. VLESS-Reality");
    expect(text).toContain("TLS 1.3 traffic to a whitelisted SNI");
    expect(text).not.toContain("No CDN needed.");
    expect(text).toContain("2. Reverse tunnel SSH through CDN");
    const guide = container.querySelector('[data-testid="mgmt-tunnel-setup-guide"]');
    expect(guide).toBeTruthy();
    expect(guide?.hasAttribute("open")).toBe(false);
    expect(text).toContain("Step-by-step instructions (VLESS-Reality)");

    // Click Enable & generate command
    const enableBtn = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Enable & generate command"),
    );
    expect(enableBtn).toBeTruthy();

    await act(async () => {
      enableBtn!.click();
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(container.textContent).toContain(
      'curl -fsSL "https://panel.example.test/api/mgmt-tunnel/bootstrap/tok_test_123" | sudo bash',
    );
    expect(container.textContent).toContain("Copy inline script");
    expect(container.textContent).toContain("Paste the one-line command into the target server first");

    await act(async () => {
      (guide!.querySelector("summary") as HTMLElement).click();
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(container.textContent).toContain("web console or SSH");
    expect(container.textContent).not.toContain("On this panel server");
    expect(container.textContent).toContain("external cloud firewall");
    expect(container.textContent).toContain("24443");
    expect(container.textContent).toContain("Online");
    const guideCopyButtons = [...(guide?.querySelectorAll("button") ?? [])].filter((b) =>
      b.textContent?.trim() === "Copy",
    );
    expect(guideCopyButtons.length).toBe(0);

    // Click Test connection
    const testBtn = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Test connection"),
    );
    await act(async () => {
      testBtn!.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(container.textContent).toContain("Connected!");
    expect(container.textContent).toContain("via VLESS-Reality");

    // Switch to CDN tab and verify CDN instructions & nginx snippet
    const cdnTab = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("2. Reverse tunnel SSH through CDN"),
    );
    await act(async () => {
      cdnTab!.click();
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(container.textContent).toContain("Step-by-step instructions (Reverse tunnel SSH through CDN)");
    expect(container.textContent).not.toContain("Nginx location block (on this panel server)");
    expect(container.textContent).toContain("any whitelisted CDN");
    expect(container.textContent).toContain("web console or SSH");

    const cdnGuide = container.querySelector('[data-testid="mgmt-tunnel-setup-guide"]');
    await act(async () => {
      (cdnGuide!.querySelector("summary") as HTMLElement).click();
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(container.querySelector('[data-testid="cdn-provider-guide-tabs"]')).toBeTruthy();
    expect(container.textContent).toContain("Yandex Cloud Console");
    expect(container.textContent).toContain("Copy these values");
    const cdnSteps = cdnGuide!.querySelectorAll(":scope > ol > li");
    expect(cdnSteps.length).toBe(4);
    expect(container.textContent).toContain("vpn-manager configures nginx");
    expect(container.textContent).not.toContain("Manual nginx config");
    expect(container.querySelector('[data-testid="cdn-manual-nginx-fallback"]')).toBeNull();
    expect(container.querySelector('[data-testid="cdn-nginx-error-fallback"]')).toBeNull();

    const vkPill = container.querySelector('[data-testid="cdn-provider-guide-vk"]') as HTMLButtonElement;
    await act(async () => {
      vkPill.click();
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(container.textContent).toContain("VK Cloud Console");
    expect(container.textContent).toContain("VK Cloud CDN docs");

    const cdnGuideCopies = [...(cdnGuide?.querySelectorAll("button") ?? [])].filter(
      (b) => b.textContent?.trim() === "Copy",
    );
    expect(cdnGuideCopies.length).toBeGreaterThan(0);
  });

  it("shows manual nginx snippet only next to automatic nginx setup failure", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;

      if (method === "GET" && url.endsWith("/api/profiles/3/mgmt-tunnel")) {
        return new Response(
          JSON.stringify({
            profile: { id: 3, label: "FR Exit", host: "203.0.113.44", sshPort: 22 },
            tunnel: null,
            panelDefaults: {
              panelHost: "panel.example.test",
              realityPort: 24443,
              realitySni: "www.microsoft.com",
              realityPublicKey: "pubkey123",
              realityShortId: "a1b2c3d4",
              cdnOriginPort: 24444,
              cdnPath: "/f00dcafebabe0000f00dcafebabe0000",
            },
            nginxSnippet:
              "location /f00dcafebabe0000f00dcafebabe0000 { proxy_pass http://127.0.0.1:24444; }",
            cdnEndpoints: [],
            cdnOriginWarning: null,
            uninstallCommand: "sudo systemctl disable --now vpn-manager-mgmt-bridge.service",
            setupGuide: {
              targetServerLabel: "FR Exit",
              targetServerHost: "203.0.113.44",
              targetServerSshPort: 22,
              panelPublicHost: "panel.example.test",
              bridgeSystemdUnit: "vpn-manager-mgmt-bridge.service",
              portalSystemdUnit: "vpn-manager-mgmt-portal.service",
              vlessReality: { portalTcpPort: 24443, targetSni: "www.microsoft.com" },
              cdn: {
                deliveryDomain: null,
                originHost: "panel.example.test",
                originHttpsPort: 443,
                webSocketPath: "/mgmt-tunnel",
                hostHeader: null,
                panelLoopbackOriginPort: 24444,
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (method === "POST" && url.endsWith("/api/profiles/3/mgmt-tunnel") && body?.mode === "cdn-ws") {
        return new Response(
          JSON.stringify({
            tunnel: {
              profileId: 3,
              mode: "cdn-ws",
              enabled: true,
              localPort: 22101,
              reverseDomain: "srv-3.mgmt.internal",
              panelHost: "panel.example.test",
              realityPort: null,
              realitySni: null,
              cdnDomain: "cdn.example.test",
              cdnPath: "/mgmt-tunnel",
              cdnOriginPort: 24444,
            },
            bootstrapToken: "tok_cdn_fail",
            bootstrapUrl: "https://panel.example.test/api/mgmt-tunnel/bootstrap/tok_cdn_fail",
            bootstrapCommand:
              'curl -fsSL "https://panel.example.test/api/mgmt-tunnel/bootstrap/tok_cdn_fail" | sudo bash',
            inlineScript: "#!/usr/bin/env bash\necho cdn",
            inlineCommand: "sudo bash <<'EOF'\necho cdn\nEOF",
            bootstrapExpiresAt: "2026-12-21T16:15:00.000Z",
            nginxSnippet: "location /mgmt-tunnel { proxy_pass http://127.0.0.1:24444; }",
            uninstallCommand: "sudo systemctl disable --now vpn-manager-mgmt-bridge.service",
            setupGuide: {
              targetServerLabel: "FR Exit",
              targetServerHost: "203.0.113.44",
              targetServerSshPort: 22,
              panelPublicHost: "panel.example.test",
              bridgeSystemdUnit: "vpn-manager-mgmt-bridge.service",
              portalSystemdUnit: "vpn-manager-mgmt-portal.service",
              vlessReality: { portalTcpPort: 24443, targetSni: "www.microsoft.com" },
              cdn: {
                deliveryDomain: "cdn.example.test",
                originHost: "panel.example.test",
                originHttpsPort: 443,
                webSocketPath: "/mgmt-tunnel",
                hostHeader: "cdn.example.test",
                panelLoopbackOriginPort: 24444,
              },
            },
            nginxConfigured: false,
            nginxError: "nginx -t failed: test",
            portalApply: { applied: true, activeTunnels: 1 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      return new Response("{}", { status: 404 });
    }) as typeof fetch;

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <ReverseTunnelModal
          profile={{
            id: 3,
            label: "FR Exit",
            host: "203.0.113.44",
            sshPort: 22,
            serverStatusError: null,
          }}
          onClose={() => {}}
          onTunnelChanged={() => {}}
          onTestConnection={async () => ({ reachable: true, transport: "cdn" })}
        />,
      );
      await new Promise((r) => setTimeout(r, 20));
    });

    const cdnTab = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("2. Reverse tunnel SSH through CDN"),
    );
    await act(async () => {
      cdnTab!.click();
      await new Promise((r) => setTimeout(r, 10));
    });

    const cdnDomainInput = container.querySelector(
      'input[placeholder="cdn.example.com"]',
    ) as HTMLInputElement;
    await act(async () => {
      const nativeInputValueSetter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        "value",
      )?.set;
      nativeInputValueSetter?.call(cdnDomainInput, "cdn.example.test");
      const Ev = (cdnDomainInput.ownerDocument.defaultView as Window & typeof globalThis).Event;
      cdnDomainInput.dispatchEvent(new Ev("input", { bubbles: true }));
      await new Promise((r) => setTimeout(r, 10));
    });

    const enableBtn = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Enable & generate command"),
    );
    await act(async () => {
      enableBtn!.click();
      await new Promise((r) => setTimeout(r, 30));
    });

    expect(container.querySelector('[data-testid="cdn-nginx-error-fallback"]')).toBeTruthy();
    expect(container.textContent).toContain("Automatic nginx setup failed");
    expect(container.textContent).toContain("Copy nginx snippet");
    expect(container.textContent).not.toContain("Manual nginx config");
  });

  it("omits cdnPath on save when field matches panel default (stale tunnel row ignored)", async () => {
    const panelPath = "/aaaabbbbccccddddeeeeffff000011112222";
    const stalePath = "/stale-old-path-from-disabled-tunnel";
    const postBodies: unknown[] = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      if (method === "POST" && body) postBodies.push(body);

      if (method === "GET" && url.endsWith("/api/profiles/9/mgmt-tunnel")) {
        return new Response(
          JSON.stringify({
            profile: { id: 9, label: "Stale", host: "203.0.113.99", sshPort: 22 },
            tunnel: {
              profileId: 9,
              mode: "cdn-ws",
              enabled: false,
              localPort: 22155,
              reverseDomain: "srv-9.mgmt.internal",
              panelHost: "panel.example.test",
              realityPort: null,
              realitySni: null,
              cdnDomain: "cdn-stale.example.test",
              cdnPath: stalePath,
              cdnOriginPort: 24444,
            },
            panelDefaults: {
              panelHost: "panel.example.test",
              realityPort: 24443,
              realitySni: "www.microsoft.com",
              realityPublicKey: "pubkey123",
              realityShortId: "a1b2c3d4",
              cdnOriginPort: 24444,
              cdnPath: panelPath,
            },
            nginxSnippet: `location ${panelPath} { proxy_pass http://127.0.0.1:24444; }`,
            cdnEndpoints: [],
            cdnOriginWarning: null,
            uninstallCommand: "sudo systemctl disable --now vpn-manager-mgmt-bridge.service",
            setupGuide: {
              targetServerLabel: "Stale",
              targetServerHost: "203.0.113.99",
              targetServerSshPort: 22,
              panelPublicHost: "panel.example.test",
              bridgeSystemdUnit: "vpn-manager-mgmt-bridge.service",
              portalSystemdUnit: "vpn-manager-mgmt-portal.service",
              vlessReality: { portalTcpPort: 24443, targetSni: "www.microsoft.com" },
              cdn: {
                deliveryDomain: "cdn-stale.example.test",
                originHost: "panel.example.test",
                originHttpsPort: 443,
                webSocketPath: panelPath,
                hostHeader: "cdn-stale.example.test",
                panelLoopbackOriginPort: 24444,
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (method === "POST" && url.endsWith("/api/profiles/9/mgmt-tunnel")) {
        return new Response(
          JSON.stringify({
            tunnel: {
              profileId: 9,
              mode: "cdn-ws",
              enabled: true,
              localPort: 22155,
              reverseDomain: "srv-9.mgmt.internal",
              panelHost: "panel.example.test",
              cdnDomain: body?.cdnDomain ?? "cdn-stale.example.test",
              cdnPath: panelPath,
              cdnOriginPort: 24444,
            },
            bootstrapToken: "tok_stale",
            bootstrapUrl: "https://panel.example.test/api/mgmt-tunnel/bootstrap/tok_stale",
            bootstrapCommand: "curl -fsSL https://panel.example.test/api/mgmt-tunnel/bootstrap/tok_stale | sudo bash",
            inlineScript: "#!/bin/sh\necho ok",
            inlineCommand: "sudo bash <<'EOF'\necho ok\nEOF",
            bootstrapExpiresAt: "2026-12-21T16:15:00.000Z",
            nginxSnippet: `location ${panelPath} { proxy_pass http://127.0.0.1:24444; }`,
            uninstallCommand: "sudo systemctl disable --now vpn-manager-mgmt-bridge.service",
            setupGuide: {
              targetServerLabel: "Stale",
              targetServerHost: "203.0.113.99",
              targetServerSshPort: 22,
              panelPublicHost: "panel.example.test",
              bridgeSystemdUnit: "vpn-manager-mgmt-bridge.service",
              portalSystemdUnit: "vpn-manager-mgmt-portal.service",
              vlessReality: { portalTcpPort: 24443, targetSni: "www.microsoft.com" },
              cdn: {
                deliveryDomain: "cdn-stale.example.test",
                originHost: "panel.example.test",
                originHttpsPort: 443,
                webSocketPath: panelPath,
                hostHeader: "cdn-stale.example.test",
                panelLoopbackOriginPort: 24444,
              },
            },
            nginxConfigured: true,
            portalApply: { applied: true, activeTunnels: 1 },
            cdnEndpoints: [],
            cdnOriginWarning: null,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      return new Response("{}", { status: 404 });
    }) as typeof fetch;

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <ReverseTunnelModal
          profile={{
            id: 9,
            label: "Stale",
            host: "203.0.113.99",
            sshPort: 22,
            serverStatusError: null,
            mgmtTunnel: { enabled: false, mode: "cdn-ws", localPort: 22155, cdnDomain: "cdn-stale.example.test" },
          }}
          onClose={() => {}}
          onTunnelChanged={async () => {}}
          onTestConnection={async () => ({ reachable: true, transport: "cdn" })}
        />,
      );
      await new Promise((r) => setTimeout(r, 30));
    });

    const pathInput = container.querySelector('input[placeholder="Generated on save"], input[placeholder*="aaaabbbb"]') as HTMLInputElement | null;
    const wsInput =
      pathInput ??
      ([...container.querySelectorAll("input")] as HTMLInputElement[]).find((el) => el.value === panelPath);
    expect(wsInput?.value).toBe(panelPath);

    const enableBtn = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Enable & generate command"),
    );
    await act(async () => {
      enableBtn!.click();
      await new Promise((r) => setTimeout(r, 40));
    });

    const cdnPost = postBodies.find(
      (b) => typeof b === "object" && b != null && (b as { mode?: string }).mode === "cdn-ws",
    ) as { cdnPath?: string; mode: string } | undefined;
    expect(cdnPost).toBeDefined();
    expect(cdnPost?.cdnPath).toBeUndefined();
  });
});
