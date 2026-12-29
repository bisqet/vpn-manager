import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

describe("RoutingPage termination mode UI", () => {
  const pageSource = readFileSync(resolve(import.meta.dir, "RoutingPage.tsx"), "utf8");

  test("includes termination mode selector on entry hop", () => {
    expect(pageSource).toContain("Traffic termination mode");
    expect(pageSource).toContain("exit_only");
    expect(pageSource).toContain("early_terminate");
    expect(pageSource).toContain("Keep hop blind");
  });

  test("shows censored red and auto amber alerts for early termination", () => {
    expect(pageSource).toContain('role="alert"');
    expect(pageSource).toContain("censored");
    expect(pageSource).toContain("alertDangerStyle");
    expect(pageSource).toContain("alertWarningStyle");
    expect(pageSource).toContain("potentially dangerous");
  });

  test("exposes Apply to servers for any hop with a routing profile", () => {
    expect(pageSource).toContain("Apply to servers");
    expect(pageSource).not.toContain("isTerminalHop && routingProfileId");
  });

  test("apply flow polls async jobs and tolerates VPN reconnect hint", () => {
    expect(pageSource).toContain("../api/routingApply");
    expect(pageSource).toContain("applyRoutingProfileToServers");
    expect(pageSource).toContain("setApplyStatusHint");
    expect(pageSource).toContain("onPollStatus");
    expect(pageSource).toContain("applyAbortRef");
    expect(pageSource).toContain("isRoutingApplyAbortError");
  });
});