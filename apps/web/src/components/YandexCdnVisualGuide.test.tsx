/**
 * @vitest-environment happy-dom
 */
import { afterEach, describe, expect, it } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { YandexCdnVisualGuide } from "./YandexCdnVisualGuide";
import { YANDEX_CDN_GUIDE_STEPS } from "./yandexCdnGuideAssets";

describe("YandexCdnVisualGuide", () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;

  afterEach(() => {
    if (root) {
      act(() => root?.unmount());
      root = null;
    }
    if (container) {
      container.remove();
      container = null;
    }
    document.body.innerHTML = "";
  });

  async function renderGuide(mode: "cdn-bypass" | "reverse-tunnel") {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(createElement(YandexCdnVisualGuide, { mode }));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }

  it("renders all seven guide steps for cdn-bypass mode", async () => {
    await renderGuide("cdn-bypass");
    expect(container!.querySelector('[data-testid="yandex-cdn-visual-guide"]')).toBeTruthy();
    expect(container!.querySelectorAll('[data-testid^="yandex-guide-step-"]').length).toBe(7);
    expect(container!.textContent).toContain("exit server's public IP");
    expect(container!.textContent).not.toContain("portal server IP");
  });

  it("shows reverse-tunnel callout for portal origin IP", async () => {
    await renderGuide("reverse-tunnel");
    expect(container!.textContent).toContain("vpn-manager portal server IP");
    expect(container!.textContent).toContain("mgmt-cdn.example.com");
  });

  it("opens lightbox on thumbnail click and navigates with Next/Prev", async () => {
    await renderGuide("cdn-bypass");
    const firstThumb = container!.querySelector(
      '[data-testid="yandex-guide-screenshot-1"]',
    ) as HTMLButtonElement;
    await act(async () => {
      firstThumb.click();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(document.body.querySelector('[data-testid="guide-screenshot-lightbox"]')).toBeTruthy();
    expect(document.body.textContent).toContain(YANDEX_CDN_GUIDE_STEPS[0]!.title);

    const nextBtn = document.body.querySelector(
      '[data-testid="guide-lightbox-next"]',
    ) as HTMLButtonElement;
    await act(async () => {
      nextBtn.click();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(document.body.textContent).toContain(YANDEX_CDN_GUIDE_STEPS[1]!.title);

    const prevBtn = document.body.querySelector(
      '[data-testid="guide-lightbox-prev"]',
    ) as HTMLButtonElement;
    await act(async () => {
      prevBtn.click();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(document.body.textContent).toContain(YANDEX_CDN_GUIDE_STEPS[0]!.title);
  });

  it("closes lightbox via Close button and Escape without removing the guide", async () => {
    await renderGuide("cdn-bypass");
    const thumb = container!.querySelector(
      '[data-testid="yandex-guide-screenshot-3"]',
    ) as HTMLButtonElement;
    await act(async () => {
      thumb.click();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(document.body.querySelector('[data-testid="guide-screenshot-lightbox"]')).toBeTruthy();

    const closeBtn = document.body.querySelector(
      '[data-testid="guide-lightbox-close"]',
    ) as HTMLButtonElement;
    await act(async () => {
      closeBtn.click();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(document.body.querySelector('[data-testid="guide-screenshot-lightbox"]')).toBeNull();
    expect(container!.querySelector('[data-testid="yandex-cdn-visual-guide"]')).toBeTruthy();

    await act(async () => {
      thumb.click();
      await new Promise((r) => setTimeout(r, 0));
    });
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(document.body.querySelector('[data-testid="guide-screenshot-lightbox"]')).toBeNull();
    expect(container!.querySelector('[data-testid="yandex-cdn-visual-guide"]')).toBeTruthy();
  });
});