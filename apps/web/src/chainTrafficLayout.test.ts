import { describe, expect, test } from "bun:test";
import {
  buildChainRoutingGraph,
  type ChainHopInput,
  type RoutingProfileInput,
} from "./chainTrafficGraph";
import {
  boxInsideSvg,
  boxesIntersect,
  collectLayoutCollisionTargets,
  layoutChainTrafficGraph,
} from "./chainTrafficLayout";

function hop(
  id: number,
  position: number,
  label: string,
  vpnProfileId: number = id,
): ChainHopInput {
  return { id, position, vpnProfileId, label };
}

function assertLayoutClearAtWidth(
  graph: ReturnType<typeof buildChainRoutingGraph>,
  width: number,
): void {
  const layout = layoutChainTrafficGraph(graph, width);
  const { nodeBoxes, labelBoxes } = collectLayoutCollisionTargets(layout);

  for (const box of nodeBoxes) {
    expect(boxInsideSvg(box, layout.width, layout.height, 0)).toBe(true);
  }
  for (const box of labelBoxes) {
    expect(boxInsideSvg(box, layout.width, layout.height, 0)).toBe(true);
  }

  for (let i = 0; i < nodeBoxes.length; i++) {
    for (let j = i + 1; j < nodeBoxes.length; j++) {
      expect(boxesIntersect(nodeBoxes[i]!, nodeBoxes[j]!, 2)).toBe(false);
    }
  }

  for (const labelBox of labelBoxes) {
    for (const nodeBox of nodeBoxes) {
      expect(boxesIntersect(labelBox, nodeBox, 2)).toBe(false);
    }
    for (const other of labelBoxes) {
      if (other === labelBox) {
        continue;
      }
      expect(boxesIntersect(labelBox, other, 1)).toBe(false);
    }
  }
}

describe("layoutChainTrafficGraph", () => {
  test("two-hop: first continues, last direct — no box overlaps at 300, 360, 1000", () => {
    const hops = [hop(1, 0, "alpha-hop"), hop(2, 1, "beta-hop")];
    const routing = new Map<number, RoutingProfileInput>();
    routing.set(1, { chainHopId: 1, defaultAction: "use_chain", rules: [] });
    routing.set(2, { chainHopId: 2, defaultAction: "direct", rules: [] });
    const graph = buildChainRoutingGraph(hops, routing);

    for (const width of [300, 360, 1000] as const) {
      assertLayoutClearAtWidth(graph, width);
    }
  });

  test("both hops have Direct and Block sinks — no box overlaps at 300, 360, 1000", () => {
    const hops = [hop(10, 0, "hop-a"), hop(11, 1, "hop-b")];
    const routing = new Map<number, RoutingProfileInput>();
    routing.set(10, {
      chainHopId: 10,
      defaultAction: "use_chain",
      rules: [{ position: 0, matchKind: "domain", matchValue: "x.test", action: "direct" }],
    });
    routing.set(11, {
      chainHopId: 11,
      defaultAction: "block",
      rules: [{ position: 0, matchKind: "cidr", matchValue: "10.0.0.0/8", action: "direct" }],
    });
    const graph = buildChainRoutingGraph(hops, routing);

    for (const width of [300, 360, 1000] as const) {
      assertLayoutClearAtWidth(graph, width);
    }
  });

  test("svg height grows beyond fixed 240 for tall narrow stacks", () => {
    const hops = [hop(1, 0, "one"), hop(2, 1, "two")];
    const routing = new Map<number, RoutingProfileInput>();
    routing.set(1, { chainHopId: 1, defaultAction: "use_chain", rules: [] });
    routing.set(2, { chainHopId: 2, defaultAction: "direct", rules: [] });
    const graph = buildChainRoutingGraph(hops, routing);
    const layout = layoutChainTrafficGraph(graph, 360);
    expect(layout.height).toBeGreaterThan(260);
  });

  test("reserves truncated-rules note space on narrow layout", () => {
    const hops = [hop(5, 0, "only")];
    const rules = Array.from({ length: 12 }, (_, i) => ({
      position: i,
      matchKind: "cidr" as const,
      matchValue: `192.0.2.${i}/32`,
      action: "block" as const,
    }));
    const routing = new Map<number, RoutingProfileInput>();
    routing.set(5, { chainHopId: 5, defaultAction: "direct", rules });
    const graph = buildChainRoutingGraph(hops, routing);
    const narrow = layoutChainTrafficGraph(graph, 360);
    const wide = layoutChainTrafficGraph(graph, 1000);
    expect(narrow.height).toBeGreaterThan(wide.height - 10);
  });
});