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
  edgeGroupKey,
  everyRoutingGroupHasPath,
  labelBoxesIntersectEdgeSegments,
  layoutChainTrafficGraph,
  layoutPathsHaveCollinearOverlap,
  pathViolatesNodeInteriorOrBorder,
  wideSinkCentersShareRow,
} from "./chainTrafficLayout";

function hop(
  id: number,
  position: number,
  label: string,
  vpnProfileId: number = id,
): ChainHopInput {
  return { id, position, vpnProfileId, label };
}

const WIDTHS = [220, 280, 300, 360, 480, 640, 1000, 1400] as const;

function longLabel(prefix: string, index: number): string {
  return `${prefix}-very-long-rule-label-number-${index}.example`;
}

function assertLayoutClear(graph: ReturnType<typeof buildChainRoutingGraph>, width: number): void {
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

  expect(everyRoutingGroupHasPath(graph, layout)).toBe(true);
  expect(labelBoxesIntersectEdgeSegments(layout)).toBe(false);
  expect(layoutPathsHaveCollinearOverlap(layout)).toBe(false);
  expect(wideSinkCentersShareRow(layout)).toBe(true);

  for (const group of layout.edgeGroups) {
    expect(pathViolatesNodeInteriorOrBorder(group.path, layout.nodeBoxes)).toBe(false);
  }
  for (const [, path] of layout.backbonePaths) {
    expect(pathViolatesNodeInteriorOrBorder(path, layout.nodeBoxes)).toBe(false);
  }

  if (layout.truncatedNote) {
    expect(layout.truncatedNote.y + 8).toBeLessThanOrEqual(layout.height);
  }
}

describe("layoutChainTrafficGraph", () => {
  test("two-hop continue then direct at all widths", () => {
    const hops = [hop(1, 0, "alpha-hop"), hop(2, 1, "beta-hop")];
    const routing = new Map<number, RoutingProfileInput>();
    routing.set(1, { chainHopId: 1, defaultAction: "use_chain", rules: [] });
    routing.set(2, { chainHopId: 2, defaultAction: "direct", rules: [] });
    const graph = buildChainRoutingGraph(hops, routing);
    for (const width of WIDTHS) {
      assertLayoutClear(graph, width);
    }
  });

  test("three hops with continue, direct and block rules on every hop", () => {
    const hops = [hop(1, 0, "h1"), hop(2, 1, "h2"), hop(3, 2, "h3")];
    const routing = new Map<number, RoutingProfileInput>();
    routing.set(1, {
      chainHopId: 1,
      defaultAction: "use_chain",
      rules: [
        { position: 0, matchKind: "domain", matchValue: "a.test", action: "direct" },
        { position: 1, matchKind: "cidr", matchValue: "10.0.0.0/8", action: "block" },
      ],
    });
    routing.set(2, {
      chainHopId: 2,
      defaultAction: "direct",
      rules: [
        { position: 0, matchKind: "domain", matchValue: "b.test", action: "use_chain" },
        { position: 1, matchKind: "domain", matchValue: "c.test", action: "block" },
      ],
    });
    routing.set(3, {
      chainHopId: 3,
      defaultAction: "block",
      rules: [{ position: 0, matchKind: "domain", matchValue: "d.test", action: "direct" }],
    });
    const graph = buildChainRoutingGraph(hops, routing);
    for (const width of WIDTHS) {
      assertLayoutClear(graph, width);
    }
  });

  test("many long rules on first hop of two-hop chain", () => {
    const hops = [hop(1, 0, "rules-a"), hop(2, 1, "rules-b")];
    const routing = new Map<number, RoutingProfileInput>();
    routing.set(1, {
      chainHopId: 1,
      defaultAction: "use_chain",
      rules: [
        ...Array.from({ length: 4 }, (_, i) => ({
          position: i,
          matchKind: "domain" as const,
          matchValue: longLabel("continue", i),
          action: "use_chain" as const,
        })),
        ...Array.from({ length: 4 }, (_, i) => ({
          position: i + 4,
          matchKind: "domain" as const,
          matchValue: longLabel("direct", i),
          action: "direct" as const,
        })),
        ...Array.from({ length: 4 }, (_, i) => ({
          position: i + 8,
          matchKind: "domain" as const,
          matchValue: longLabel("block", i),
          action: "block" as const,
        })),
      ],
    });
    routing.set(2, { chainHopId: 2, defaultAction: "direct", rules: [] });
    const graph = buildChainRoutingGraph(hops, routing);
    for (const width of WIDTHS) {
      assertLayoutClear(graph, width);
    }
    const wide = layoutChainTrafficGraph(graph, 1000);
    expect(wide.narrow).toBe(false);
    const sinkYs = [...wide.positions.entries()]
      .filter(([id]) => id.startsWith("sink:"))
      .map(([, p]) => p.y);
    expect(new Set(sinkYs).size).toBeLessThanOrEqual(1);
  });

  test("eight long rule labels stack in groups", () => {
    const hops = [hop(9, 0, "rules-hop")];
    const rules = Array.from({ length: 8 }, (_, i) => ({
      position: i,
      matchKind: "domain" as const,
      matchValue: `very-long-rule-label-number-${i}.example`,
      action: "block" as const,
    }));
    const routing = new Map<number, RoutingProfileInput>();
    routing.set(9, { chainHopId: 9, defaultAction: "direct", rules });
    const graph = buildChainRoutingGraph(hops, routing);
    for (const width of WIDTHS) {
      assertLayoutClear(graph, width);
    }
    const layout = layoutChainTrafficGraph(graph, 360);
    const blockGroup = layout.edgeGroups.find((g) => g.variant === "block");
    expect(blockGroup?.labels.some((l) => l.text.includes("+"))).toBe(true);
  });

  test("more than eight rules shows truncated note inside svg", () => {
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
    const layout = layoutChainTrafficGraph(graph, 360);
    expect(layout.truncatedNote).toBeDefined();
    assertLayoutClear(graph, 360);
  });

  test("narrow layout left-aligns hop column", () => {
    const hops = [hop(1, 0, "a"), hop(2, 1, "b")];
    const routing = new Map<number, RoutingProfileInput>([
      [1, { chainHopId: 1, defaultAction: "use_chain", rules: [] }],
      [2, { chainHopId: 2, defaultAction: "direct", rules: [] }],
    ]);
    const graph = buildChainRoutingGraph(hops, routing);
    const layout = layoutChainTrafficGraph(graph, 360);
    expect(layout.narrow).toBe(true);
    expect(layout.positions.get("entry")!.x).toBe(layout.positions.get("hop:1")!.x);
    expect(layout.positions.get("hop:1")!.x).toBe(12 + 116 / 2);
  });

  test("two sinks at tight narrow widths", () => {
    const hops = [hop(1, 0, "dual")];
    const routing = new Map<number, RoutingProfileInput>();
    routing.set(1, {
      chainHopId: 1,
      defaultAction: "direct",
      rules: [{ position: 0, matchKind: "domain", matchValue: "x.test", action: "block" }],
    });
    const graph = buildChainRoutingGraph(hops, routing);
    for (const width of [220, 240] as const) {
      assertLayoutClear(graph, width);
      expect(graph.nodes.some((n) => n.id === "sink:1:direct")).toBe(true);
      expect(graph.nodes.some((n) => n.id === "sink:1:block")).toBe(true);
    }
  });

  test("dual sinks and continue rules at 220 240 250", () => {
    const hops = [hop(1, 0, "a"), hop(2, 1, "b")];
    const routing = new Map<number, RoutingProfileInput>();
    routing.set(1, {
      chainHopId: 1,
      defaultAction: "use_chain",
      rules: [
        { position: 0, matchKind: "domain", matchValue: "dir.test", action: "direct" },
        { position: 1, matchKind: "domain", matchValue: "blk.test", action: "block" },
      ],
    });
    routing.set(2, {
      chainHopId: 2,
      defaultAction: "direct",
      rules: [
        { position: 0, matchKind: "domain", matchValue: "c2.test", action: "use_chain" },
        { position: 1, matchKind: "domain", matchValue: "b2.test", action: "block" },
      ],
    });
    const graph = buildChainRoutingGraph(hops, routing);
    for (const width of [220, 240, 250] as const) {
      assertLayoutClear(graph, width);
    }
  });

  test("groups collapse duplicate targets", () => {
    const hops = [hop(1, 0, "a")];
    const routing = new Map<number, RoutingProfileInput>();
    routing.set(1, {
      chainHopId: 1,
      defaultAction: "direct",
      rules: [
        { position: 0, matchKind: "domain", matchValue: "x.test", action: "block" },
        { position: 1, matchKind: "domain", matchValue: "y.test", action: "block" },
      ],
    });
    const graph = buildChainRoutingGraph(hops, routing);
    const key = edgeGroupKey("hop:1", "sink:1:block");
    const layout = layoutChainTrafficGraph(graph, 480);
    expect(layout.edgeGroups.filter((g) => g.groupKey === key).length).toBe(1);
  });
});