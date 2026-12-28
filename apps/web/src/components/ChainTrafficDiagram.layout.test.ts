import { describe, expect, test } from "bun:test";
import { buildChainRoutingGraph } from "../chainTrafficGraph";
import { layoutChainTrafficNodes } from "./ChainTrafficDiagram";

describe("ChainTrafficDiagram layout", () => {
  test("narrow width stacks hops vertically without horizontal overlap", () => {
    const hops = [
      { id: 1, position: 0, label: "Entry hop", vpnProfileId: 10 },
      { id: 2, position: 1, label: "Exit hop", vpnProfileId: 20 },
    ];
    const routing = new Map([
      [1, { id: 1, defaultAction: "use_chain" as const, rules: [] }],
      [2, { id: 2, defaultAction: "direct" as const, rules: [] }],
    ]);
    const graph = buildChainRoutingGraph(hops, routing);
    const wide = layoutChainTrafficNodes(graph, 960);
    const narrow = layoutChainTrafficNodes(graph, 375);

    const wideEntry = wide.positions.get("entry")!;
    const wideHop1 = wide.positions.get("hop:1")!;
    expect(wideHop1.y).toBe(wideEntry.y);

    const nEntry = narrow.positions.get("entry")!;
    const nHop1 = narrow.positions.get("hop:1")!;
    const nHop2 = narrow.positions.get("hop:2")!;
    expect(nHop1.y).toBeGreaterThan(nEntry.y);
    expect(nHop2.y).toBeGreaterThan(nHop1.y);
    expect(narrow.height).toBeGreaterThan(wide.height - 40);
  });
});