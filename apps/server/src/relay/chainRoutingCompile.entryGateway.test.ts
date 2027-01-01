import { describe, expect, test } from "bun:test";
import {
  compileEffectiveEntryRouting,
  compileEffectiveExitRouting,
  compileExitGatewayRouting,
  entryHopWantsEarlyTermination,
} from "./chainRoutingCompile";

describe("entry and gateway routing compile", () => {
  const entryHop = {
    defaultAction: "use_chain" as const,
    terminationMode: "early_terminate" as const,
    rules: [
      { matchKind: "domain" as const, matchValue: ".blocked.test", action: "block" as const },
      { matchKind: "domain" as const, matchValue: ".direct.test", action: "direct" as const },
    ],
  };
  const exitHop = {
    defaultAction: "direct" as const,
    terminationMode: "exit_only" as const,
    rules: [{ matchKind: "domain" as const, matchValue: ".exit.block", action: "block" as const }],
  };

  test("compileEffectiveEntryRouting maps actions to local semantics", () => {
    const entry = compileEffectiveEntryRouting({ entry: entryHop, exit: exitHop });
    expect(entry?.rules.map((r) => r.action)).toEqual(["block", "direct"]);
    expect(entry?.defaultAction).toBe("chain");
  });

  test("compileExitGatewayRouting uses exit hop only", () => {
    const gw = compileExitGatewayRouting({ entry: entryHop, exit: exitHop });
    expect(gw?.rules).toEqual([
      { matchKind: "domain", matchValue: ".exit.block", action: "block" },
    ]);
    expect(gw?.defaultAction).toBe("direct");
  });

  test("use_chain-only early_terminate is a no-op (no local termination)", () => {
    const compiled = {
      entry: { ...entryHop, terminationMode: "early_terminate" as const, defaultAction: "use_chain" as const, rules: [] },
      exit: exitHop,
    };
    expect(entryHopWantsEarlyTermination(compiled)).toBe(false);
    expect(compileEffectiveEntryRouting(compiled)).toBeNull();
  });

  test("exit_only compileEffectiveExitRouting unchanged without early flags", () => {
    const a = compileEffectiveExitRouting(
      { entry: { ...entryHop, terminationMode: "exit_only" }, exit: exitHop },
      { ruHubSocksPort: 10_900 },
    );
    const b = compileEffectiveExitRouting(
      { entry: { ...entryHop, terminationMode: "exit_only" }, exit: exitHop },
      { ruHubSocksPort: 10_900, entryTerminatesLocally: false },
    );
    expect(a).toEqual(b);
  });

  test("entryTerminatesLocally maps entry direct to direct not ru_exit on exit sidecars", () => {
    const withRu = compileEffectiveExitRouting(
      { entry: entryHop, exit: null },
      { ruHubSocksPort: 10_900 },
    );
    const local = compileEffectiveExitRouting(
      { entry: entryHop, exit: null },
      { ruHubSocksPort: 10_900, entryTerminatesLocally: true },
    );
    expect(withRu?.rules.find((r) => r.matchValue === ".direct.test")?.action).toBe("ru_exit");
    expect(local?.rules.find((r) => r.matchValue === ".direct.test")?.action).toBe("direct");
  });
});