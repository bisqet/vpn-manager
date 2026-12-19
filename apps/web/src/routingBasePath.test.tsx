import { describe, expect, test } from "bun:test";
import { act } from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter, Navigate, Route, Routes } from "react-router-dom";
import { getRouterBasename, withAppBase } from "./basePath";

const SECRET = "secret1234567890";

describe("web base path routing", () => {
  test("withAppBase prefixes API paths from injected global", () => {
    window.__VPN_MANAGER_BASE_PATH__ = `/${SECRET}`;
    expect(withAppBase("/api/auth/me")).toBe(`/${SECRET}/api/auth/me`);
    delete window.__VPN_MANAGER_BASE_PATH__;
  });

  test("getRouterBasename uses base href when global is absent", () => {
    delete window.__VPN_MANAGER_BASE_PATH__;
    const base = document.createElement("base");
    base.setAttribute("href", `/${SECRET}/`);
    document.head.appendChild(base);
    expect(getRouterBasename()).toBe(`/${SECRET}`);
    document.head.removeChild(base);
  });

  test("Navigate to /vpns keeps browser path under secret prefix", async () => {
    window.__VPN_MANAGER_BASE_PATH__ = `/${SECRET}`;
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
    delete window.__VPN_MANAGER_BASE_PATH__;
  });
});