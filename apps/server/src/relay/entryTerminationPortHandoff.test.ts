import { describe, expect, test } from "bun:test";
import { withDefaultRelayConfig } from "./defaults";
import { buildTerminatedPublicPortsWaitShell } from "./entryTerminationPortHandoff";
import type { EntryTerminationPlan } from "./relayEntryTermination";

describe("buildTerminatedPublicPortsWaitShell", () => {
  test("waits on each terminated public port with correct protocol", () => {
    const plan: EntryTerminationPlan = {
      early: true,
      terminatedServices: ["hy2", "vision"],
      passthroughServices: ["selfsteal"],
    };
    const config = withDefaultRelayConfig({ name: "lab" });
    const shell = buildTerminatedPublicPortsWaitShell(plan, config);
    expect(shell).toContain("wait_terminated_port");
    expect(shell).toContain("wait_terminated_port 25443 udp");
    expect(shell).toContain("wait_terminated_port 9443 tcp");
    expect(shell).toContain("still held after entry backbone restart");
    expect(shell).toContain("pkill -x rathole");
    expect(shell).toContain("/docker/e2e-mode");
  });

  test("noop when not early", () => {
    const plan: EntryTerminationPlan = { early: false, terminatedServices: [], passthroughServices: ["vision"] };
    expect(buildTerminatedPublicPortsWaitShell(plan, withDefaultRelayConfig({ name: "lab" }))).toBe("true");
  });
});