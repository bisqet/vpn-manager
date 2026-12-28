import type { ChainTrafficGraph, GraphLink, GraphLinkVariant } from "./chainTrafficGraph";
import { hopNodeId } from "./chainTrafficGraph";

export const NARROW_LAYOUT_BREAKPOINT = 420;
const H_MARGIN = 12;
const LABEL_LINE_GAP = 13;
const SECTION_PAD = 14;

export const HOP_BOX = { w: 116, h: 40 };
export const SINK_BOX = { w: 88, h: 28, hWithHop: 38 };
export const ENTRY_PILL = { w: 52, h: 22 };

export type LayoutBox = { x: number; y: number; w: number; h: number };

export type LinkLabelLine = {
  text: string;
  title: string;
  x: number;
  y: number;
  textAnchor: "start" | "middle" | "end";
  maxWidthPx: number;
};

export type EdgeGroupLayout = {
  groupKey: string;
  sourceId: string;
  targetId: string;
  variant: GraphLinkVariant;
  linkIds: string[];
  path: [number, number][];
  labels: LinkLabelLine[];
};

export type LegendItemPlacement = {
  label: string;
  colorKey: GraphLinkVariant | "backbone";
  x: number;
  y: number;
};

export type ChainTrafficLayout = {
  width: number;
  height: number;
  narrow: boolean;
  positions: Map<string, { x: number; y: number }>;
  backbonePaths: Map<string, [number, number][]>;
  edgeGroups: EdgeGroupLayout[];
  legendItems: LegendItemPlacement[];
  truncatedNote?: { x: number; y: number; text: string; textAnchor: "start" | "end" };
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

export function edgeGroupKey(sourceId: string, targetId: string): string {
  return `${sourceId}\0${targetId}`;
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

function sinkNodeIds(graph: ChainTrafficGraph, hopId: number): { direct?: string; block?: string } {
  const direct = `sink:${hopId}:direct`;
  const block = `sink:${hopId}:block`;
  return {
    direct: graph.nodes.some((n) => n.id === direct) ? direct : undefined,
    block: graph.nodes.some((n) => n.id === block) ? block : undefined,
  };
}

function hopLabelForSink(graph: ChainTrafficGraph, sinkId: string): string | undefined {
  const node = graph.nodes.find((n) => n.id === sinkId);
  if (!node?.chainHopId) {
    return undefined;
  }
  return graph.nodes.find((x) => x.kind === "hop" && x.chainHopId === node.chainHopId)?.label;
}

function nodeBoxCenter(cx: number, cy: number, kind: "entry" | "hop" | "sink", withHopSub: boolean): LayoutBox {
  if (kind === "entry") {
    return { x: cx - ENTRY_PILL.w / 2, y: cy - ENTRY_PILL.h / 2, w: ENTRY_PILL.w, h: ENTRY_PILL.h };
  }
  if (kind === "hop") {
    return { x: cx - HOP_BOX.w / 2, y: cy - HOP_BOX.h / 2, w: HOP_BOX.w, h: HOP_BOX.h };
  }
  const h = withHopSub ? SINK_BOX.hWithHop : SINK_BOX.h;
  return { x: cx - SINK_BOX.w / 2, y: cy - h / 2, w: SINK_BOX.w, h: h };
}

function labelLineBox(line: LinkLabelLine): LayoutBox {
  const charW = 5.2;
  const w = Math.min(line.text.length * charW + 6, line.maxWidthPx + 6);
  let x = line.x;
  if (line.textAnchor === "middle") {
    x -= w / 2;
  } else if (line.textAnchor === "end") {
    x -= w;
  }
  return { x, y: line.y - 8, w, h: 10 };
}

function textBox(x: number, y: number, text: string, textAnchor: "start" | "middle" | "end"): LayoutBox {
  const w = text.length * 5.2 + 6;
  let left = x;
  if (textAnchor === "middle") {
    left = x - w / 2;
  } else if (textAnchor === "end") {
    left = x - w;
  }
  return { x: left, y: y - 8, w, h: 10 };
}

function truncateToWidth(text: string, maxPx: number): string {
  const maxChars = Math.max(4, Math.floor((maxPx - 6) / 5.2));
  if (text.length <= maxChars) {
    return text;
  }
  return `${text.slice(0, maxChars - 1)}…`;
}

function buildGroupLabels(
  labels: string[],
  x: number,
  startY: number,
  textAnchor: "start" | "middle" | "end",
  maxWidthPx: number,
): LinkLabelLine[] {
  const fullTitle = labels.join("\n");
  const lines: LinkLabelLine[] = [];
  const show = labels.slice(0, 3);
  for (let i = 0; i < show.length; i++) {
    lines.push({
      text: truncateToWidth(show[i]!, maxWidthPx),
      title: fullTitle,
      x,
      y: startY + i * LABEL_LINE_GAP,
      textAnchor,
      maxWidthPx,
    });
  }
  const rest = labels.length - show.length;
  if (rest > 0) {
    lines.push({
      text: `+${rest} more`,
      title: fullTitle,
      x,
      y: startY + show.length * LABEL_LINE_GAP,
      textAnchor,
      maxWidthPx,
    });
  }
  return lines;
}

function groupRoutingLinks(links: GraphLink[]): Map<string, GraphLink[]> {
  const groups = new Map<string, GraphLink[]>();
  for (const link of links) {
    if (link.variant === "backbone") {
      continue;
    }
    const key = edgeGroupKey(link.sourceId, link.targetId);
    const list = groups.get(key) ?? [];
    list.push(link);
    groups.set(key, list);
  }
  return groups;
}

function wideLayoutFits(width: number, hopOrder: number[], graph: ChainTrafficGraph): boolean {
  const padding = 20;
  const n = hopOrder.length;
  if (n === 0) {
    return true;
  }
  let colW = 150;
  let total = padding + colW * (n + 1.5);
  for (const hid of hopOrder) {
    const sinks = sinkNodeIds(graph, hid);
    if (sinks.direct && sinks.block) {
      colW = Math.max(colW, 210);
    }
  }
  total = padding + colW * (n + 1.5) + padding;
  return total <= width && width >= NARROW_LAYOUT_BREAKPOINT;
}

function narrowTwoColumnsFit(width: number): boolean {
  const hopRight = H_MARGIN + HOP_BOX.w;
  const sinkLeft = width - H_MARGIN - SINK_BOX.w;
  return sinkLeft >= hopRight + 16;
}

function sinkHalfHeight(graph: ChainTrafficGraph, sinkId: string): number {
  return hopLabelForSink(graph, sinkId) ? SINK_BOX.hWithHop / 2 : SINK_BOX.h / 2;
}

function layoutNarrow(graph: ChainTrafficGraph, width: number): ChainTrafficLayout {
  const hopCenterX = H_MARGIN + HOP_BOX.w / 2;
  const backboneX = hopCenterX;
  const continueX = hopCenterX + 36;
  const twoCol = narrowTwoColumnsFit(width);
  const sinkCenterX = width - H_MARGIN - SINK_BOX.w / 2;
  const groupMap = groupRoutingLinks(graph.links);

  const hopOrder = orderedHopIdsFromBackbone(graph.links);
  const positions = new Map<string, { x: number; y: number }>();
  const backbonePaths = new Map<string, [number, number][]>();
  const edgeGroups: EdgeGroupLayout[] = [];

  const entryCy = H_MARGIN + ENTRY_PILL.h / 2;
  positions.set("entry", { x: hopCenterX, y: entryCy });
  const entryBottom = entryCy + ENTRY_PILL.h / 2;

  type HopSpan = { id: number; top: number; bottom: number; cy: number };
  const hopSpans: HopSpan[] = [];
  let hopTop = entryBottom + SECTION_PAD;
  for (const hid of hopOrder) {
    const top = hopTop;
    const bottom = hopTop + HOP_BOX.h;
    hopSpans.push({ id: hid, top, bottom, cy: top + HOP_BOX.h / 2 });
    hopTop += estimateSectionHeight(graph, hopOrder, hopSpans.length - 1, width, twoCol);
  }

  for (let i = 0; i < hopSpans.length; i++) {
    const { id: hid, top, bottom, cy } = hopSpans[i]!;
    positions.set(hopNodeId(hid), { x: hopCenterX, y: cy });

    const sinks = sinkNodeIds(graph, hid);
    const sinkIds: string[] = [];
    if (sinks.direct) {
      sinkIds.push(sinks.direct);
    }
    if (sinks.block) {
      sinkIds.push(sinks.block);
    }

    if (sinkIds.length > 0) {
      if (twoCol) {
        let sinkCursor = top + 2;
        for (const sid of sinkIds) {
          const key = edgeGroupKey(hopNodeId(hid), sid);
          const links = groupMap.get(key) ?? [];
          const labelCount = links.filter((l) => l.label).length;
          const lineCount = Math.min(labelCount, 3) + (labelCount > 3 ? 1 : 0);
          sinkCursor += lineCount > 0 ? lineCount * LABEL_LINE_GAP + 12 : 0;
          const half = sinkHalfHeight(graph, sid);
          const scy = sinkCursor + half;
          positions.set(sid, { x: sinkCenterX, y: scy });
          sinkCursor += half * 2 + 10;
        }
      } else {
        const stackX = hopCenterX + HOP_BOX.w / 2 + 18 + SINK_BOX.w / 2;
        let sinkCursor = bottom + 10;
        for (const sid of sinkIds) {
          const half = sinkHalfHeight(graph, sid);
          const scy = sinkCursor + half;
          positions.set(sid, { x: stackX, y: scy });
          sinkCursor += half * 2 + 8;
        }
      }
    }

    for (const sid of sinkIds) {
      const key = edgeGroupKey(hopNodeId(hid), sid);
      const links = groupMap.get(key) ?? [];
      if (links.length === 0) {
        continue;
      }
      const labels = links.map((l) => l.label).filter((x): x is string => Boolean(x));
      const sinkPos = positions.get(sid)!;
      const half = sinkHalfHeight(graph, sid);
      const sinkTop = sinkPos.y - half;
      const hopRight = hopCenterX + HOP_BOX.w / 2;
      const hopBottom = cy + HOP_BOX.h / 2;
      const offset = sid.endsWith(":block") ? 8 : 0;
      let minRouteY = hopBottom + 4;
      for (const otherSid of sinkIds) {
        if (otherSid === sid) {
          continue;
        }
        const otherPos = positions.get(otherSid);
        if (otherPos && otherPos.y < sinkPos.y) {
          const otherHalf = sinkHalfHeight(graph, otherSid);
          minRouteY = Math.max(minRouteY, otherPos.y + otherHalf + 4);
        }
      }
      const routeY = Math.max(minRouteY, sinkTop - 10);
      const path: [number, number][] = twoCol
        ? [
            [hopRight, cy],
            [hopRight, routeY],
            [sinkCenterX + offset, routeY],
            [sinkCenterX + offset, sinkTop],
          ]
        : [
            [hopRight, cy],
            [hopRight, routeY],
            [sinkPos.x - SINK_BOX.w / 2, routeY],
            [sinkPos.x - SINK_BOX.w / 2, sinkTop],
          ];
      const lineCount = Math.min(labels.length, 3) + (labels.length > 3 ? 1 : 0);
      const labelStartY = sinkTop - 4 - lineCount * LABEL_LINE_GAP;
      const labelLines = buildGroupLabels(
        labels,
        width - H_MARGIN,
        labelStartY,
        "end",
        width - 2 * H_MARGIN,
      );
      edgeGroups.push({
        groupKey: key,
        sourceId: hopNodeId(hid),
        targetId: sid,
        variant: links[0]!.variant,
        linkIds: links.map((l) => l.id),
        path,
        labels: labelLines,
      });
    }
  }

  const sinkStackBottomForHop = (hopId: number): number => {
    const sinks = sinkNodeIds(graph, hopId);
  let maxBottom = 0;
    for (const sid of [sinks.direct, sinks.block].filter(Boolean) as string[]) {
      const p = positions.get(sid);
      if (!p) {
        continue;
      }
      const half = sinkHalfHeight(graph, sid);
      maxBottom = Math.max(maxBottom, p.y + half);
    }
    return maxBottom;
  };

  for (let i = 0; i < hopSpans.length - 1; i++) {
    const cur = hopSpans[i]!;
    const next = hopSpans[i + 1]!;
    const hid = cur.id;
    const nextHopId = next.id;
    const key = edgeGroupKey(hopNodeId(hid), hopNodeId(nextHopId));
    const links = groupMap.get(key) ?? [];
    if (links.length === 0) {
      continue;
    }
    const labels = links.map((l) => l.label).filter((x): x is string => Boolean(x));
    const gapStart = Math.max(cur.bottom, sinkStackBottomForHop(hid));
    const gapEnd = next.top;
    const gapMid = (gapStart + gapEnd) / 2;
    const labelX = hopCenterX + HOP_BOX.w / 2 + 10;
    const sinkColumnLeft = sinkCenterX - SINK_BOX.w / 2;
    const maxW = Math.max(40, sinkColumnLeft - labelX - 6);
    const labelLines = buildGroupLabels(labels, labelX, gapMid - 6, "start", maxW);
    edgeGroups.push({
      groupKey: key,
      sourceId: hopNodeId(hid),
      targetId: hopNodeId(nextHopId),
      variant: "continue",
      linkIds: links.map((l) => l.id),
      path: [
        [continueX, cur.bottom],
        [continueX, next.top],
      ],
      labels: labelLines,
    });
  }

  if (hopSpans.length > 0) {
    backbonePaths.set("link:backbone:entry", [
      [backboneX, entryBottom],
      [backboneX, hopSpans[0]!.top],
    ]);
    for (let i = 0; i < hopSpans.length - 1; i++) {
      backbonePaths.set(`link:backbone:${hopSpans[i]!.id}`, [
        [backboneX, hopSpans[i]!.bottom],
        [backboneX, hopSpans[i + 1]!.top],
      ]);
    }
  }

  return finalizeLayout(graph, width, true, positions, backbonePaths, edgeGroups);
}

function estimateSectionHeight(
  graph: ChainTrafficGraph,
  hopOrder: number[],
  index: number,
  _width: number,
  twoCol: boolean,
): number {
  const hid = hopOrder[index]!;
  const sinks = sinkNodeIds(graph, hid);
  const sinkCount = (sinks.direct ? 1 : 0) + (sinks.block ? 1 : 0);
  let sinkExtra = 0;
  if (sinkCount > 0) {
    let labelsExtra = 0;
    for (const variant of ["direct", "block"] as const) {
      const sid = sinks[variant];
      if (!sid) {
        continue;
      }
      const linkCount = graph.links.filter(
        (l) => l.sourceId === hopNodeId(hid) && l.targetId === sid && l.label,
      ).length;
      const lineCount = Math.min(linkCount, 3) + (linkCount > 3 ? 1 : 0);
      labelsExtra += lineCount > 0 ? lineCount * LABEL_LINE_GAP + 12 : 0;
    }
    if (twoCol) {
      sinkExtra = labelsExtra + sinkCount * (SINK_BOX.hWithHop + 10);
    } else {
      sinkExtra = sinkCount * (SINK_BOX.hWithHop + 8) + 12 + labelsExtra;
    }
  }

  let continueRows = 0;
  const nextId = hopOrder[index + 1];
  if (nextId !== undefined) {
    const linkCount = graph.links.filter(
      (l) =>
        l.sourceId === hopNodeId(hid) &&
        l.targetId === hopNodeId(nextId) &&
        l.variant === "continue",
    ).length;
    if (linkCount > 0) {
      continueRows = Math.min(linkCount, 3) + (linkCount > 3 ? 1 : 0);
    }
  }
  const gap = Math.max(sinkExtra, continueRows * LABEL_LINE_GAP + SECTION_PAD * 2, SECTION_PAD + 12);
  return HOP_BOX.h + gap;
}

function layoutWide(graph: ChainTrafficGraph, width: number): ChainTrafficLayout {
  const padding = 20;
  const hopOrder = orderedHopIdsFromBackbone(graph.links);
  const n = hopOrder.length;
  let colW = 150;
  for (const hid of hopOrder) {
    const sinks = sinkNodeIds(graph, hid);
    if (sinks.direct && sinks.block) {
      colW = Math.max(colW, 210);
    }
  }
  colW = Math.max(colW, Math.min(150, (width - 2 * padding) / Math.max(n + 2, 2)));

  const hopY = 88;
  const continueLaneY = hopY - 36;
  const positions = new Map<string, { x: number; y: number }>();
  const backbonePaths = new Map<string, [number, number][]>();
  const edgeGroups: EdgeGroupLayout[] = [];

  positions.set("entry", { x: padding + colW * 0.5, y: hopY });
  hopOrder.forEach((hid, i) => {
    positions.set(hopNodeId(hid), { x: padding + colW * (i + 1.5), y: hopY });
  });

  let sinkRowY = hopY + HOP_BOX.h / 2 + 56;
  for (const hid of hopOrder) {
    const hopPos = positions.get(hopNodeId(hid))!;
    const sinks = sinkNodeIds(graph, hid);
    const hasBoth = Boolean(sinks.direct && sinks.block);
    let labelReserve = 0;
    for (const sid of [sinks.direct, sinks.block].filter(Boolean) as string[]) {
      const linkCount = graph.links.filter(
        (l) => l.sourceId === hopNodeId(hid) && l.targetId === sid && l.label,
      ).length;
      const lineCount = Math.min(linkCount, 3) + (linkCount > 3 ? 1 : 0);
      labelReserve = Math.max(labelReserve, lineCount > 0 ? lineCount * LABEL_LINE_GAP + 14 : 0);
    }
    sinkRowY += labelReserve;
    const rowY = sinkRowY;
    if (sinks.direct) {
      positions.set(sinks.direct, { x: hasBoth ? hopPos.x - 66 : hopPos.x, y: rowY });
    }
    if (sinks.block) {
      positions.set(sinks.block, { x: hasBoth ? hopPos.x + 66 : hopPos.x, y: rowY });
    }
    if (sinks.direct || sinks.block) {
      sinkRowY += SINK_BOX.hWithHop + 20;
    }
  }

  for (const link of graph.links) {
    if (link.variant === "backbone") {
      const s = positions.get(link.sourceId);
      const t = positions.get(link.targetId);
      if (s && t) {
        backbonePaths.set(link.id, [
          [s.x, s.y],
          [t.x, t.y],
        ]);
      }
    }
  }

  const groupMap = groupRoutingLinks(graph.links);
  for (const [key, links] of groupMap) {
    const first = links[0]!;
    const s = positions.get(first.sourceId);
    const t = positions.get(first.targetId);
    if (!s || !t) {
      continue;
    }
    const labels = links.map((l) => l.label).filter((x): x is string => Boolean(x));
    if (first.variant === "continue" && first.targetId.startsWith("hop:")) {
      const path: [number, number][] = [
        [s.x + 40, s.y],
        [s.x + 40, continueLaneY],
        [t.x - 40, continueLaneY],
        [t.x - 40, t.y],
      ];
      const midX = (s.x + 40 + t.x - 40) / 2;
      const labelLines = buildGroupLabels(labels, midX, continueLaneY - 8, "middle", Math.abs(t.x - s.x));
      edgeGroups.push({
        groupKey: key,
        sourceId: first.sourceId,
        targetId: first.targetId,
        variant: "continue",
        linkIds: links.map((l) => l.id),
        path,
        labels: labelLines,
      });
    } else if (!first.targetId.startsWith("hop:")) {
      const half = sinkHalfHeight(graph, first.targetId);
      const sinkTop = t.y - half;
      const path: [number, number][] = [
        [s.x, s.y + HOP_BOX.h / 2],
        [t.x, sinkTop],
      ];
      const lineCount = Math.min(labels.length, 3) + (labels.length > 3 ? 1 : 0);
      const labelStartY = sinkTop - 4 - lineCount * LABEL_LINE_GAP;
      const labelLines = buildGroupLabels(
        labels,
        t.x,
        labelStartY,
        "middle",
        SINK_BOX.w + 40,
      );
      edgeGroups.push({
        groupKey: key,
        sourceId: first.sourceId,
        targetId: first.targetId,
        variant: first.variant,
        linkIds: links.map((l) => l.id),
        path,
        labels: labelLines,
      });
    }
  }

  return finalizeLayout(graph, width, false, positions, backbonePaths, edgeGroups);
}

function finalizeLayout(
  graph: ChainTrafficGraph,
  width: number,
  narrow: boolean,
  positions: Map<string, { x: number; y: number }>,
  backbonePaths: Map<string, [number, number][]>,
  edgeGroups: EdgeGroupLayout[],
): ChainTrafficLayout {
  const labelBoxes: LayoutBox[] = [];
  for (const group of edgeGroups) {
    for (const line of group.labels) {
      labelBoxes.push(labelLineBox(line));
    }
  }

  const nodeBoxes = new Map<string, LayoutBox>();
  for (const node of graph.nodes) {
    const p = positions.get(node.id);
    if (!p) {
      continue;
    }
    const kind = node.kind === "entry" ? "entry" : node.kind === "hop" ? "hop" : "sink";
    const withHopSub = kind === "sink" && Boolean(hopLabelForSink(graph, node.id));
    nodeBoxes.set(node.id, nodeBoxCenter(p.x, p.y, kind, withHopSub));
  }

  let contentBottom = H_MARGIN;
  for (const box of nodeBoxes.values()) {
    contentBottom = Math.max(contentBottom, box.y + box.h);
  }
  for (const box of labelBoxes) {
    contentBottom = Math.max(contentBottom, box.y + box.h);
  }

  const legendItems: LegendItemPlacement[] = [];
  const items: [string, GraphLinkVariant | "backbone"][] = [
    ["Backbone", "backbone"],
    ["Continue", "continue"],
    ["Direct", "direct"],
    ["Block", "block"],
  ];
  const itemPitch = narrow ? 72 : 88;
  let ly = contentBottom + 16;
  let lx = H_MARGIN;
  const legendMaxX = width - H_MARGIN;
  for (const [label, colorKey] of items) {
    if (narrow && lx + itemPitch > legendMaxX) {
      lx = H_MARGIN;
      ly += 18;
    }
    legendItems.push({ label, colorKey, x: lx, y: ly });
    lx += itemPitch;
  }
  const legendBottom = ly + 14;

  const truncatedHopIds = Object.keys(graph.truncatedRuleCountByHopId);
  let truncatedNote: ChainTrafficLayout["truncatedNote"];
  if (truncatedHopIds.length > 0) {
    const total = truncatedHopIds.reduce((a, k) => a + (graph.truncatedRuleCountByHopId[Number(k)] ?? 0), 0);
    const noteY = narrow ? legendBottom + 10 : ly + 4;
    const text = narrow
      ? `+${total} more rule(s) — Routing page`
      : `+${total} more rule(s) — edit on Routing page`;
    truncatedNote = {
      x: narrow ? H_MARGIN : width - H_MARGIN,
      y: noteY,
      text,
      textAnchor: narrow ? "start" : "end",
    };
    labelBoxes.push(textBox(truncatedNote.x, truncatedNote.y, text, truncatedNote.textAnchor));
  }

  let height = legendBottom + H_MARGIN;
  if (truncatedNote) {
    height = Math.max(height, truncatedNote.y + 18);
  }

  return {
    width,
    height,
    narrow,
    positions,
    backbonePaths,
    edgeGroups,
    legendItems,
    truncatedNote,
    nodeBoxes,
    labelBoxes,
  };
}

export function layoutChainTrafficGraph(graph: ChainTrafficGraph, width: number): ChainTrafficLayout {
  const hopOrder = orderedHopIdsFromBackbone(graph.links);
  const useNarrow = width < NARROW_LAYOUT_BREAKPOINT || !wideLayoutFits(width, hopOrder, graph);
  if (useNarrow) {
    return layoutNarrow(graph, width);
  }
  return layoutWide(graph, width);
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

function pointInBox(x: number, y: number, box: LayoutBox, margin: number): boolean {
  return x >= box.x - margin && x <= box.x + box.w + margin && y >= box.y - margin && y <= box.y + box.h + margin;
}

function segmentHitsBox(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  box: LayoutBox,
  allowA: boolean,
  allowB: boolean,
): boolean {
  const samples = 8;
  for (let i = 0; i <= samples; i++) {
    const t = i / samples;
    const x = ax + (bx - ax) * t;
    const y = ay + (by - ay) * t;
    if (!allowA && i === 0) {
      continue;
    }
    if (!allowB && i === samples) {
      continue;
    }
    if (pointInBox(x, y, box, 1)) {
      return true;
    }
  }
  return false;
}

export function pathInteriorIntersectsNodeBoxes(
  path: [number, number][],
  nodeBoxes: Map<string, LayoutBox>,
  allowedNodeIds: Set<string>,
): boolean {
  for (let i = 0; i < path.length - 1; i++) {
    const [ax, ay] = path[i]!;
    const [bx, by] = path[i + 1]!;
    for (const [nodeId, box] of nodeBoxes) {
      if (allowedNodeIds.has(nodeId)) {
        continue;
      }
      if (segmentHitsBox(ax, ay, bx, by, box, false, false)) {
        return true;
      }
    }
  }
  return false;
}

export function everyRoutingGroupHasPath(
  graph: ChainTrafficGraph,
  layout: ChainTrafficLayout,
): boolean {
  const groups = groupRoutingLinks(graph.links);
  for (const key of groups.keys()) {
    if (!layout.edgeGroups.some((g) => g.groupKey === key)) {
      return false;
    }
  }
  return true;
}