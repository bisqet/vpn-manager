import type { ChainTrafficGraph, GraphLink } from "./chainTrafficGraph";
import { hopNodeId } from "./chainTrafficGraph";

export const NARROW_LAYOUT_BREAKPOINT = 420;

export const HOP_BOX = { w: 116, h: 40 };
export const SINK_BOX = { w: 88, h: 28, hWithHop: 38 };
export const ENTRY_PILL = { w: 52, h: 22 };

export type LayoutBox = { x: number; y: number; w: number; h: number };

export type LinkLabelPlacement = {
  x: number;
  y: number;
  textAnchor: "start" | "middle" | "end";
};

export type ChainTrafficLayout = {
  width: number;
  height: number;
  narrow: boolean;
  positions: Map<string, { x: number; y: number }>;
  linkPaths: Map<string, [number, number][]>;
  linkLabels: Map<string, LinkLabelPlacement>;
  nodeBoxes: Map<string, LayoutBox>;
  labelBoxes: LayoutBox[];
};

export function boxesIntersect(a: LayoutBox, b: LayoutBox, gap = 0): boolean {
  return (
    a.x - gap < b.x + b.w + gap &&
    a.x + a.w + gap > b.x - gap &&
    a.y - gap < b.y + b.h + gap &&
    a.y + a.h + gap > b.y - gap
  );
}

export function boxInsideSvg(box: LayoutBox, width: number, height: number, margin = 0): boolean {
  return (
    box.x >= margin &&
    box.y >= margin &&
    box.x + box.w <= width - margin &&
    box.y + box.h <= height - margin
  );
}

function orderedHopIdsFromBackbone(links: GraphLink[]): number[] {
  const nextFrom = new Map<string, string>();
  for (const l of links) {
    if (l.variant !== "backbone") {
      continue;
    }
    nextFrom.set(l.sourceId, l.targetId);
  }
  const ids: number[] = [];
  let cur: string | undefined = nextFrom.get("entry");
  while (cur?.startsWith("hop:")) {
    ids.push(Number(cur.slice(4)));
    cur = nextFrom.get(cur);
  }
  return ids;
}

function nodeBoxCenter(cx: number, cy: number, kind: string, hasHopSubLabel?: boolean): LayoutBox {
  if (kind === "entry") {
    return {
      x: cx - ENTRY_PILL.w / 2,
      y: cy - ENTRY_PILL.h / 2,
      w: ENTRY_PILL.w,
      h: ENTRY_PILL.h,
    };
  }
  if (kind === "hop") {
    return { x: cx - HOP_BOX.w / 2, y: cy - HOP_BOX.h / 2, w: HOP_BOX.w, h: HOP_BOX.h };
  }
  const h = hasHopSubLabel ? SINK_BOX.hWithHop : SINK_BOX.h;
  return { x: cx - SINK_BOX.w / 2, y: cy - h / 2, w: SINK_BOX.w, h: h };
}

function approxLinkLabelBox(text: string, x: number, y: number, textAnchor: string): LayoutBox {
  const len = Math.min(text.length, 36);
  const w = len * 5.2 + 8;
  const h = 14;
  let left = x;
  if (textAnchor === "middle") {
    left = x - w / 2;
  } else if (textAnchor === "end") {
    left = x - w;
  }
  return { x: left, y: y - 10, w, h };
}

function hopIdFromSource(sourceId: string): number {
  return Number(sourceId.slice(4));
}

function registerLinkLabel(
  link: GraphLink,
  base: LinkLabelPlacement,
  labelBoxes: LayoutBox[],
  nodeBoxes: LayoutBox[],
  width: number,
  height: number,
  linkLabels: Map<string, LinkLabelPlacement>,
  stackIndex: number,
): void {
  if (!link.label) {
    return;
  }
  let placement = { ...base, y: base.y + stackIndex * 14 };
  for (let attempt = 0; attempt < 10; attempt++) {
    const box = approxLinkLabelBox(link.label, placement.x, placement.y, placement.textAnchor);
    let clear = boxInsideSvg(box, width, height, 2);
    if (clear) {
      for (const nodeBox of nodeBoxes) {
        if (boxesIntersect(box, nodeBox, 2)) {
          clear = false;
          break;
        }
      }
    }
    if (clear) {
      for (const other of labelBoxes) {
        if (boxesIntersect(box, other, 1)) {
          clear = false;
          break;
        }
      }
    }
    if (clear) {
      linkLabels.set(link.id, placement);
      labelBoxes.push(box);
      return;
    }
    placement = { ...placement, y: placement.y + 12 };
  }
  linkLabels.set(link.id, placement);
  labelBoxes.push(
    approxLinkLabelBox(link.label, placement.x, placement.y, placement.textAnchor),
  );
}

function sinkExists(graph: ChainTrafficGraph, hopId: number, kind: "direct" | "block"): boolean {
  const id = kind === "direct" ? `sink:${hopId}:direct` : `sink:${hopId}:block`;
  return graph.nodes.some((n) => n.id === id);
}

function narrowSinkSideX(
  centerX: number,
  width: number,
  padding: number,
  side: "left" | "right",
): number {
  const inward = HOP_BOX.w / 2 + SINK_BOX.w / 2 + 10;
  if (side === "left") {
    return Math.max(padding + SINK_BOX.w / 2, centerX - inward);
  }
  return Math.min(width - padding - SINK_BOX.w / 2, centerX + inward);
}

export function layoutChainTrafficGraph(graph: ChainTrafficGraph, width: number): ChainTrafficLayout {
  const narrow = width < NARROW_LAYOUT_BREAKPOINT;
  const padding = 20;
  const hopOrder = orderedHopIdsFromBackbone(graph.links);
  const n = hopOrder.length;
  const lastHopId = n > 0 ? hopOrder[n - 1]! : undefined;

  const positions = new Map<string, { x: number; y: number }>();
  const linkPaths = new Map<string, [number, number][]>();
  const linkLabels = new Map<string, LinkLabelPlacement>();
  const labelBoxes: LayoutBox[] = [];

  const truncatedHopIds = Object.keys(graph.truncatedRuleCountByHopId);
  const hasTruncatedNote = truncatedHopIds.length > 0;
  const legendReserve = 40;
  const truncatedReserve = narrow && hasTruncatedNote ? 22 : 0;
  const bottomReserve = legendReserve + truncatedReserve + padding;

  if (narrow) {
    const centerX = width / 2;
    const backboneX = centerX - 18;
    const continueX = centerX + 22;
    const hopGap = 108;
    let y = padding + ENTRY_PILL.h / 2 + 8;
    positions.set("entry", { x: centerX, y });

    hopOrder.forEach((hid) => {
      y += hopGap;
      positions.set(hopNodeId(hid), { x: centerX, y });
    });

    const sinkBelowY = y + hopGap * 0.72;

    for (const node of graph.nodes) {
      if (node.kind !== "sink_direct" && node.kind !== "sink_block") {
        continue;
      }
      const hid = node.chainHopId;
      if (hid === undefined) {
        continue;
      }
      const hopPos = positions.get(hopNodeId(hid));
      if (!hopPos) {
        continue;
      }
      const isLast = hid === lastHopId;
      const hasDirect = sinkExists(graph, hid, "direct");
      const hasBlock = sinkExists(graph, hid, "block");

      if (isLast) {
        if (node.kind === "sink_direct") {
          if (hasDirect && hasBlock) {
            positions.set(node.id, { x: centerX - 50, y: sinkBelowY });
          } else {
            positions.set(node.id, { x: centerX, y: sinkBelowY });
          }
        } else if (hasDirect && hasBlock) {
          positions.set(node.id, { x: centerX + 50, y: sinkBelowY });
        } else {
          positions.set(node.id, { x: centerX, y: sinkBelowY });
        }
      } else {
        const sinkY = hopPos.y + HOP_BOX.h / 2 + 32;
        if (node.kind === "sink_direct") {
          positions.set(node.id, {
            x: narrowSinkSideX(centerX, width, padding, "left"),
            y: sinkY,
          });
        } else {
          positions.set(node.id, {
            x: narrowSinkSideX(centerX, width, padding, "right"),
            y: sinkY,
          });
        }
      }
    }

    const entryPos = positions.get("entry")!;
    if (hopOrder.length > 0) {
      const firstHop = positions.get(hopNodeId(hopOrder[0]!))!;
      linkPaths.set("link:backbone:entry", [
        [backboneX, entryPos.y + ENTRY_PILL.h / 2],
        [backboneX, firstHop.y - HOP_BOX.h / 2],
      ]);
    }
    for (let i = 0; i < hopOrder.length - 1; i++) {
      const a = positions.get(hopNodeId(hopOrder[i]!))!;
      const b = positions.get(hopNodeId(hopOrder[i + 1]!))!;
      linkPaths.set(`link:backbone:${hopOrder[i]}`, [
        [backboneX, a.y + HOP_BOX.h / 2],
        [backboneX, b.y - HOP_BOX.h / 2],
      ]);
    }

    const narrowNodeBoxes = buildNodeBoxes(graph, positions);
    const labelSlotByHop = new Map<number, number>();
    const takeLabelSlot = (hopId: number): number => {
      const n = labelSlotByHop.get(hopId) ?? 0;
      labelSlotByHop.set(hopId, n + 1);
      return n;
    };
    let layoutHeightEstimate = 320;

    for (const link of graph.links) {
      if (link.variant === "backbone") {
        continue;
      }
      const s = positions.get(link.sourceId);
      const t = positions.get(link.targetId);
      if (!s || !t) {
        continue;
      }
      const sourceHopId = hopIdFromSource(link.sourceId);
      if (link.variant === "continue") {
        linkPaths.set(link.id, [
          [continueX, s.y],
          [continueX, t.y],
        ]);
        registerLinkLabel(
          link,
          {
            x: continueX + 10,
            y: (s.y + t.y) / 2 + 4,
            textAnchor: "start",
          },
          labelBoxes,
          [...narrowNodeBoxes.values()],
          width,
          layoutHeightEstimate,
          linkLabels,
          takeLabelSlot(sourceHopId),
        );
      } else {
        const tgtIsHop = link.targetId.startsWith("hop:");
        if (tgtIsHop) {
          continue;
        }
        const sinkPos = t;
        const srcHopId = Number(link.sourceId.slice(4));
        const isLastHop = srcHopId === lastHopId;
        const sinkKind = link.targetId.includes(":direct") ? "direct" : "block";
        const sinkHalfH =
          graph.nodes.find((n) => n.id === link.targetId)?.chainHopId !== undefined
            ? SINK_BOX.hWithHop / 2
            : SINK_BOX.h / 2;
        if (isLastHop) {
          linkPaths.set(link.id, [
            [s.x, s.y + HOP_BOX.h / 2],
            [sinkPos.x, sinkPos.y - sinkHalfH],
          ]);
          if (link.label) {
            const hopBottom = s.y + HOP_BOX.h / 2;
            registerLinkLabel(
              link,
              {
                x: continueX + 10,
                y: hopBottom + 10,
                textAnchor: "start",
              },
              labelBoxes,
              [...narrowNodeBoxes.values()],
              width,
              layoutHeightEstimate,
              linkLabels,
              takeLabelSlot(sourceHopId),
            );
          }
        } else {
          const hopEdgeX = s.x - HOP_BOX.w / 2;
          const sinkEdgeX =
            sinkPos.x + (sinkKind === "direct" ? SINK_BOX.w / 2 : -SINK_BOX.w / 2);
          linkPaths.set(link.id, [
            [hopEdgeX, s.y],
            [hopEdgeX, sinkPos.y],
            [sinkEdgeX, sinkPos.y],
          ]);
          if (link.label) {
            registerLinkLabel(
              link,
              {
                x: continueX + 10,
                y: sinkPos.y + 2,
                textAnchor: "start",
              },
              labelBoxes,
              [...narrowNodeBoxes.values()],
              width,
              layoutHeightEstimate,
              linkLabels,
              takeLabelSlot(sourceHopId),
            );
          }
        }
      }
    }

    let maxY = padding;
    for (const node of graph.nodes) {
      const p = positions.get(node.id);
      if (!p) {
        continue;
      }
      if (node.kind === "entry") {
        maxY = Math.max(maxY, p.y + ENTRY_PILL.h / 2);
      } else if (node.kind === "hop") {
        maxY = Math.max(maxY, p.y + HOP_BOX.h / 2);
      } else {
        const hopLabel =
          node.chainHopId !== undefined
            ? graph.nodes.find((x) => x.kind === "hop" && x.chainHopId === node.chainHopId)?.label
            : undefined;
        const h = hopLabel ? SINK_BOX.hWithHop : SINK_BOX.h;
        maxY = Math.max(maxY, p.y + h / 2);
      }
    }
    for (const box of labelBoxes) {
      maxY = Math.max(maxY, box.y + box.h);
    }
    layoutHeightEstimate = Math.max(200, maxY + bottomReserve);
    const height = layoutHeightEstimate;
    const nodeBoxes = narrowNodeBoxes;
    return {
      width,
      height,
      narrow: true,
      positions,
      linkPaths,
      linkLabels,
      nodeBoxes,
      labelBoxes,
    };
  }

  const hopY = 72;
  const continueLaneY = hopY + 62;
  const usable = Math.max(200, width - 2 * padding);
  const colW = n > 0 ? Math.min(150, usable / Math.max(n + 2, 2)) : usable / 3;

  positions.set("entry", { x: padding + colW * 0.5, y: hopY });
  hopOrder.forEach((hid, i) => {
    positions.set(hopNodeId(hid), { x: padding + colW * (i + 1.5), y: hopY });
  });

  const sinkRowY = Math.max(continueLaneY + 44, hopY + 120);

  for (const node of graph.nodes) {
    if (node.kind !== "sink_direct" && node.kind !== "sink_block") {
      continue;
    }
    const hid = node.chainHopId;
    if (hid === undefined) {
      continue;
    }
    const hopPos = positions.get(hopNodeId(hid));
    if (!hopPos) {
      continue;
    }
    const hasDirect = sinkExists(graph, hid, "direct");
    const hasBlock = sinkExists(graph, hid, "block");

    if (node.kind === "sink_direct") {
      if (hasDirect && hasBlock) {
        positions.set(node.id, { x: hopPos.x - 56, y: sinkRowY });
      } else {
        positions.set(node.id, { x: hopPos.x, y: sinkRowY });
      }
    } else if (hasDirect && hasBlock) {
      positions.set(node.id, { x: hopPos.x + 56, y: sinkRowY });
    } else {
      positions.set(node.id, { x: hopPos.x, y: sinkRowY });
    }
  }

  const wideNodeBoxes = buildNodeBoxes(graph, positions);
  const wideLabelSlotByHop = new Map<number, number>();
  const takeWideLabelSlot = (hopId: number): number => {
    const n = wideLabelSlotByHop.get(hopId) ?? 0;
    wideLabelSlotByHop.set(hopId, n + 1);
    return n;
  };
  let wideHeightEstimate = sinkRowY + 80;

  for (const link of graph.links) {
    const s = positions.get(link.sourceId);
    const t = positions.get(link.targetId);
    if (!s || !t) {
      continue;
    }
    const sourceHopId = hopIdFromSource(link.sourceId);
    if (link.variant === "backbone") {
      linkPaths.set(link.id, [
        [s.x, s.y],
        [t.x, t.y],
      ]);
      continue;
    }
    if (link.variant === "continue") {
      linkPaths.set(link.id, [
        [s.x, s.y],
        [s.x, continueLaneY],
        [t.x, continueLaneY],
        [t.x, t.y],
      ]);
      registerLinkLabel(
        link,
        {
          x: (s.x + t.x) / 2,
          y: continueLaneY + 14,
          textAnchor: "middle",
        },
        labelBoxes,
        [...wideNodeBoxes.values()],
        width,
        wideHeightEstimate,
        linkLabels,
        takeWideLabelSlot(sourceHopId),
      );
    } else {
      linkPaths.set(link.id, [
        [s.x, s.y + HOP_BOX.h / 2],
        [s.x, (s.y + t.y) / 2],
        [t.x, (s.y + t.y) / 2],
        [t.x, t.y - (t.y > s.y ? SINK_BOX.hWithHop / 2 : SINK_BOX.h / 2)],
      ]);
      const midY = (s.y + HOP_BOX.h / 2 + t.y) / 2;
      registerLinkLabel(
        link,
        {
          x: s.x + (t.x > s.x ? 12 : t.x < s.x ? -12 : 14),
          y: midY - 6,
          textAnchor: t.x >= s.x ? "start" : "end",
        },
        labelBoxes,
        [...wideNodeBoxes.values()],
        width,
        wideHeightEstimate,
        linkLabels,
        takeWideLabelSlot(sourceHopId),
      );
    }
  }

  let maxY = sinkRowY + SINK_BOX.hWithHop / 2;
  for (const box of labelBoxes) {
    maxY = Math.max(maxY, box.y + box.h);
  }
  maxY = Math.max(maxY, continueLaneY + 28);
  wideHeightEstimate = Math.max(220, maxY + bottomReserve);
  const height = wideHeightEstimate;

  return {
    width,
    height,
    narrow: false,
    positions,
    linkPaths,
    linkLabels,
    nodeBoxes: wideNodeBoxes,
    labelBoxes,
  };
}

function buildNodeBoxes(
  graph: ChainTrafficGraph,
  positions: Map<string, { x: number; y: number }>,
): Map<string, LayoutBox> {
  const nodeBoxes = new Map<string, LayoutBox>();
  for (const node of graph.nodes) {
    const p = positions.get(node.id);
    if (!p) {
      continue;
    }
    const hopLabel =
      node.chainHopId !== undefined
        ? graph.nodes.find((x) => x.kind === "hop" && x.chainHopId === node.chainHopId)?.label
        : undefined;
    const hasHopSub = Boolean(hopLabel);
    nodeBoxes.set(
      node.id,
      nodeBoxCenter(p.x, p.y, node.kind === "entry" ? "entry" : node.kind === "hop" ? "hop" : "sink", hasHopSub),
    );
  }
  return nodeBoxes;
}

export function collectLayoutCollisionTargets(layout: ChainTrafficLayout): {
  nodeBoxes: LayoutBox[];
  labelBoxes: LayoutBox[];
} {
  return {
    nodeBoxes: [...layout.nodeBoxes.values()],
    labelBoxes: layout.labelBoxes,
  };
}