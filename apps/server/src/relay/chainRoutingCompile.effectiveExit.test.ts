import { describe, expect, test } from "bun:test";
import { compileEffectiveExitRouting } from "./chainRoutingCompile";

describe("compileEffectiveExitRouting", () => {
  const entryBase = {
    defaultAction: "use_chain" as const,
    terminationMode: "exit_only" as const,
    rules: [] as const,
  };

  test("entry block and direct map to block and ru_exit before exit rules", () => {
    const effective = compileEffectiveExitRouting(
      {
        entry: {
          ...entryBase,
          rules: [
            { matchKind: "domain", matchValue: ".entry.block", action: "block" },
            { matchKind: "domain", matchValue: ".entry.direct", action: "direct" },
            { matchKind: "domain", matchValue: ".passthrough", action: "use_chain" },
          ],
        },
        exit: {
          defaultAction: "direct",
          terminationMode: "exit_only",
          rules: [{ matchKind: "cidr", matchValue: "192.0.2.0/24", action: "block" }],
        },
      },
      { ruHubSocksPort: 10881 },
    );
    expect(effective?.rules.map((r) => r.action)).toEqual(["block", "ru_exit", "block"]);
  });

  test("includes entry rules during Stage 1 when early_terminate is selected", () => {
    const effective = compileEffectiveExitRouting(
      {
        entry: {
          defaultAction: "direct",
          terminationMode: "early_terminate",
          rules: [{ matchKind: "domain", matchValue: ".entry.stage1", action: "block" }],
        },
        exit: {
          defaultAction: "block",
          terminationMode: "exit_only",
          rules: [],
        },
      },
      { ruHubSocksPort: 10881 },
    );
    expect(effective?.rules).toEqual([
      { matchKind: "domain", matchValue: ".entry.stage1", action: "block" },
    ]);
    expect(effective?.defaultAction).toBe("block");
  });

  test("entry default direct becomes ru_exit default when exit uses use_chain", () => {
    const effective = compileEffectiveExitRouting(
      {
        entry: { ...entryBase, defaultAction: "direct" },
        exit: { defaultAction: "use_chain", terminationMode: "exit_only", rules: [] },
      },
      { ruHubSocksPort: 10881 },
    );
    expect(effective?.defaultAction).toBe("ru_exit");
  });
});