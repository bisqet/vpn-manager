import { describe, expect, test } from "bun:test";
import { act } from "react";
import ReactDOM from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter, Navigate, Route, Routes } from "react-router-dom";
import App from "./App";
import { getRouterBasename, withAppBase } from "./basePath";

const SECRET = "secret1234567890";

describe("web base path routing", () => {
  test("withAppBase prefixes API paths from base href tag", () => {
    const base = document.createElement("base");
    base.setAttribute("href", `/${SECRET}/`);
    document.head.appendChild(base);
    expect(withAppBase("/api/auth/me")).toBe(`/${SECRET}/api/auth/me`);
    document.head.removeChild(base);
  });

  test("getRouterBasename uses base href", () => {
    const base = document.createElement("base");
    base.setAttribute("href", `/${SECRET}/`);
    document.head.appendChild(base);
    expect(getRouterBasename()).toBe(`/${SECRET}`);
    document.head.removeChild(base);
  });

  test("Navigate to /vpns keeps browser path under secret prefix", async () => {
    const base = document.createElement("base");
    base.setAttribute("href", `/${SECRET}/`);
    document.head.appendChild(base);
    window.location.href = `http://localhost/${SECRET}/`;

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = ReactDOM.createRoot(container);

    await act(async () => {
      root.render(
        <BrowserRouter basename={getRouterBasename()}>
          <Routes>
            <Route index element={<Navigate to="/vpns" replace />} />
            <Route path="/vpns" element={<div id="vpns-page" />} />
          </Routes>
        </BrowserRouter>,
      );
    });

    expect(window.location.pathname).toBe(`/${SECRET}/vpns`);
    root.unmount();
    document.body.removeChild(container);
    document.head.removeChild(base);
  });

  test("unauthenticated /vpns redirects to /login under secret prefix without fetching profiles", async () => {
    const base = document.createElement("base");
    base.setAttribute("href", `/${SECRET}/`);
    document.head.appendChild(base);
    window.location.href = `http://localhost/${SECRET}/vpns`;

    const fetchedUrls: string[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      fetchedUrls.push(url);
      if (url.endsWith("/api/auth/me")) {
        return new Response(JSON.stringify({ user: null }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/api/auth/capabilities")) {
        return new Response(JSON.stringify({ totpRequired: false }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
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
            <BrowserRouter basename={getRouterBasename()}>
              <App />
            </BrowserRouter>
          </QueryClientProvider>,
        );
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });

      expect(window.location.pathname).toBe(`/${SECRET}/login`);
      expect(fetchedUrls.some((u) => u.includes("/api/profiles"))).toBe(false);
    } finally {
      globalThis.fetch = origFetch;
      root.unmount();
      document.body.removeChild(container);
      document.head.removeChild(base);
    }
  });
});