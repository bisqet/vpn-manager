import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

describe("routing navigation and page", () => {
  test("desktop nav includes /routing after Chains", () => {
    const appSource = readFileSync(resolve(import.meta.dir, "App.tsx"), "utf8");
    const navMatch = appSource.match(/const navItems = \[([\s\S]*?)\] as const;/);
    expect(navMatch).not.toBeNull();
    const block = navMatch![1]!;
    expect(block).toContain('path: "/routing"');
    expect(block.indexOf('label: "Chains"')).toBeLessThan(block.indexOf('label: "Routing"'));
  });

  test("RoutingPage source exposes Save and Apply to servers controls", () => {
    const pageSource = readFileSync(resolve(import.meta.dir, "pages/RoutingPage.tsx"), "utf8");
    expect(pageSource).toContain("Save changes");
    expect(pageSource).toContain("Apply to servers");
    expect(pageSource).toContain("Routing rules editor");
  });
});