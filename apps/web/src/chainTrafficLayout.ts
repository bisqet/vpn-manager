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

function wideColumnWidth(hopOrder: number[], graph: ChainTrafficGraph): number {
  for (const hid of hopOrder) {
    const sinks = sinkNodeIds(graph, hid);
    if (sinks.direct && sinks.block) {
      return 250;
    }
  }
  return 150;
}

function wideLayoutFits(width: number, hopOrder: number[], graph: ChainTrafficGraph): boolean {
  const padding = 20;
  const n = hopOrder.length;
  if (n === 0) {
    return true;
  }
  const colW = wideColumnWidth(hopOrder, graph);
  const required = padding + 90 + colW * n + padding;
  return required <= width && width >= NARROW_LAYOUT_BREAKPOINT;
}

function narrowUsesStackedSinks(width: number, hopCenterX: number): boolean {
  const hopRight = hopCenterX + HOP_BOX.w / 2;
  const sinkLeft = width - H_MARGIN - SINK_BOX.w;
  return sinkLeft < hopRight + 24;
}

function groupLabelLineCount(labelCount: number): number {
  if (labelCount === 0) {
    return 0;
  }
  return Math.min(labelCount, 3) + (labelCount > 3 ? 1 : 0);
}

function labelBlockBottom(startY: number, lineCount: number): number {
  if (lineCount === 0) {
    return startY;
  }
  const lastLineY = startY + (lineCount - 1) * LABEL_LINE_GAP;
  return lastLineY - 8 + 10;
}

function sinkHalfHeight(graph: ChainTrafficGraph, sinkId: string): number {
  return hopLabelForSink(graph, sinkId) ? SINK_BOX.hWithHop / 2 : SINK_BOX.h / 2;
}

function layoutNarrow(graph: ChainTrafficGraph, width: number): ChainTrafficLayout {
  const hopCenterX = H_MARGIN + HOP_BOX.w / 2;
  const hopLeft = hopCenterX - HOP_BOX.w / 2;
  const hopRight = hopCenterX + HOP_BOX.w / 2;
  const stacked = narrowUsesStackedSinks(width, hopCenterX);
  const backboneX = stacked ? hopLeft + 12 : hopCenterX;
  const continueX = stacked ? hopLeft + 22 : hopCenterX + 36;
  const sinkCenterX = width - H_MARGIN - SINK_BOX.w / 2;
  const groupMap = groupRoutingLinks(graph.links);
  const hopOrder = orderedHopIdsFromBackbone(graph.links);

  const positions = new Map<string, { x: number; y: number }>();
  const backbonePaths = new Map<string, [number, number][]>();
  const edgeGroups: EdgeGroupLayout[] = [];

  const entryCy = H_MARGIN + ENTRY_PILL.h / 2;
  const entryX = stacked ? H_MARGIN + ENTRY_PILL.w / 2 : backboneX;
  positions.set("entry", { x: entryX, y: entryCy });
  const entryBottom = entryCy + ENTRY_PILL.h / 2;

  type HopSpan = { id: number; top: number; bottom: number };
  const hopSpans: HopSpan[] = [];
  let hopTop = entryBottom + SECTION_PAD;

  for (let hi = 0; hi < hopOrder.length; hi++) {
    const hid = hopOrder[hi]!;
    const cy = hopTop + HOP_BOX.h / 2;
    const hopBottom = hopTop + HOP_BOX.h;
    positions.set(hopNodeId(hid), { x: hopCenterX, y: cy });
    hopSpans.push({ id: hid, top: hopTop, bottom: hopBottom });

    let cursor = hopBottom + 12;
    const sinks = sinkNodeIds(graph, hid);
    const sinkIds: string[] = [];
    if (sinks.direct) {
      sinkIds.push(sinks.direct);
    }
    if (sinks.block) {
      sinkIds.push(sinks.block);
    }

    let sinkIndex = 0;
    for (const sid of sinkIds) {
      const key = edgeGroupKey(hopNodeId(hid), sid);
      const links = groupMap.get(key) ?? [];
      const labels = links.map((l) => l.label).filter((x): x is string => Boolean(x));
      const half = sinkHalfHeight(graph, sid);
      const sinkTop = cursor;
      const scy = sinkTop + half;
      positions.set(sid, { x: sinkCenterX, y: scy });
      const sinkLeftEdge = sinkCenterX - SINK_BOX.w / 2;
      const hopCyOffset = sinkIndex === 0 ? -6 : 6;

      let path: [number, number][];
      const outerIndex = sinkIds.length - 1 - sinkIndex;
      let laneX: number;
      let labelMarginX: number;
      if (stacked) {
        const laneBase = Math.min(sinkLeftEdge - 12, hopRight - 12);
        laneX = laneBase - 8 * sinkIndex;
        labelMarginX = laneBase;
        path = [
          [laneX, hopBottom],
          [laneX, scy],
          [sinkLeftEdge, scy],
        ];
      } else {
        laneX = hopRight + 8 + 6 * outerIndex;
        labelMarginX = hopRight + 26;
        path = [
          [hopRight, cy + hopCyOffset],
          [laneX, cy + hopCyOffset],
          [laneX, scy],
          [sinkLeftEdge, scy],
        ];
      }

      const lineCount = groupLabelLineCount(labels.length);
      const labelStartY = scy + half + 12;
      const maxW = Math.max(40, width - H_MARGIN - (labelMarginX + 6));
      const labelLines =
        lineCount > 0
          ? buildGroupLabels(labels, width - H_MARGIN, labelStartY, "end", maxW)
          : [];

      edgeGroups.push({
        groupKey: key,
        sourceId: hopNodeId(hid),
        targetId: sid,
        variant: links[0]!.variant,
        linkIds: links.map((l) => l.id),
        path,
        labels: labelLines,
      });

      cursor = lineCount > 0 ? labelBlockBottom(labelStartY, lineCount) + 12 : scy + half + 12;
      sinkIndex += 1;
    }

    const nextHopId = hopOrder[hi + 1];
    let nextHopTop = hopTop + HOP_BOX.h;
    if (nextHopId !== undefined) {
      const contKey = edgeGroupKey(hopNodeId(hid), hopNodeId(nextHopId));
      const contLinks = groupMap.get(contKey) ?? [];
      if (contLinks.length > 0) {
        const contLabels = contLinks.map((l) => l.label).filter((x): x is string => Boolean(x));
        const labelX = continueX + 8;
        const maxW = Math.max(40, width - H_MARGIN - labelX);
        const labelStartY = cursor + 6;
        const lineCount = groupLabelLineCount(contLabels.length);
        const labelLines = buildGroupLabels(contLabels, labelX, labelStartY, "start", maxW);
        cursor = labelBlockBottom(labelStartY, lineCount) + 12;
        nextHopTop = cursor + 4;
        edgeGroups.push({
          groupKey: contKey,
          sourceId: hopNodeId(hid),
          targetId: hopNodeId(nextHopId),
          variant: "continue",
          linkIds: contLinks.map((l) => l.id),
          path: [
            [continueX, hopBottom],
            [continueX, nextHopTop],
          ],
          labels: labelLines,
        });
      } else {
        nextHopTop = cursor + 4;
      }
      hopTop = nextHopTop;
    }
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

function layoutWide(graph: ChainTrafficGraph, width: number): ChainTrafficLayout {
  const padding = 20;
  const hopOrder = orderedHopIdsFromBackbone(graph.links);
  const colW = wideColumnWidth(hopOrder, graph);
  const groupMap = groupRoutingLinks(graph.links);

  let maxContinueLines = 0;
  for (let i = 0; i < hopOrder.length - 1; i++) {
    const hid = hopOrder[i]!;
    const nextId = hopOrder[i + 1]!;
    const contLinks = groupMap.get(edgeGroupKey(hopNodeId(hid), hopNodeId(nextId))) ?? [];
    const labelCount = contLinks.filter((l) => l.label).length;
    maxContinueLines = Math.max(maxContinueLines, groupLabelLineCount(labelCount));
  }

  const continueLaneY =
    maxContinueLines > 0
      ? Math.max(36, 16 + (maxContinueLines - 1) * LABEL_LINE_GAP + 6)
      : 52;
  const hopY = continueLaneY + 36;

  const hopBottom = hopY + HOP_BOX.h / 2;
  const sinkRowY = hopBottom + 32 + SINK_BOX.hWithHop / 2;
  const routeY = hopBottom + 16;

  const positions = new Map<string, { x: number; y: number }>();
  const backbonePaths = new Map<string, [number, number][]>();
  const edgeGroups: EdgeGroupLayout[] = [];

  const entryX = padding + 45;
  const hopXForIndex = (i: number): number => padding + 90 + colW * (i + 0.5);

  positions.set("entry", { x: entryX, y: hopY });
  hopOrder.forEach((hid, i) => {
    positions.set(hopNodeId(hid), { x: hopXForIndex(i), y: hopY });
  });

  for (const hid of hopOrder) {
    const hopPos = positions.get(hopNodeId(hid))!;
    const sinks = sinkNodeIds(graph, hid);
    const hasBoth = Boolean(sinks.direct && sinks.block);
    if (sinks.direct) {
      positions.set(sinks.direct, { x: hasBoth ? hopPos.x - 60 : hopPos.x, y: sinkRowY });
    }
    if (sinks.block) {
      positions.set(sinks.block, { x: hasBoth ? hopPos.x + 60 : hopPos.x, y: sinkRowY });
    }
  }

  for (const link of graph.links) {
    if (link.variant === "backbone") {
      const s = positions.get(link.sourceId);
      const t = positions.get(link.targetId);
      if (s && t) {
        if (link.sourceId === "entry") {
          backbonePaths.set(link.id, [
            [s.x + ENTRY_PILL.w / 2, s.y],
            [t.x - HOP_BOX.w / 2, t.y],
          ]);
        } else {
          backbonePaths.set(link.id, [
            [s.x + HOP_BOX.w / 2, s.y],
            [t.x - HOP_BOX.w / 2, t.y],
          ]);
        }
      }
    }
  }

  for (const [key, links] of groupMap) {
    const first = links[0]!;
    const s = positions.get(first.sourceId);
    const t = positions.get(first.targetId);
    if (!s || !t) {
      continue;
    }
    const labels = links.map((l) => l.label).filter((x): x is string => Boolean(x));
    if (first.variant === "continue" && first.targetId.startsWith("hop:")) {
      const hopTop = hopY - HOP_BOX.h / 2;
      const path: [number, number][] = [
        [s.x + 40, hopTop],
        [s.x + 40, continueLaneY],
        [t.x - 40, continueLaneY],
        [t.x - 40, hopTop],
      ];
      const lineCount = groupLabelLineCount(labels.length);
      const lastLineY = continueLaneY - 6;
      const labelStartY = lastLineY - (lineCount - 1) * LABEL_LINE_GAP;
      const midX = (s.x + 40 + t.x - 40) / 2;
      const labelLines = buildGroupLabels(labels, midX, labelStartY, "middle", colW - 12);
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
      const hopPos = positions.get(first.sourceId)!;
      const hopId = Number(first.sourceId.slice(4));
      const hopSinks = sinkNodeIds(graph, hopId);
      const hasBoth = Boolean(hopSinks.direct && hopSinks.block);
      const sinkMaxW = hasBoth ? 112 : colW - 12;
      const exitX =
        first.targetId.endsWith(":direct") && hasBoth
          ? hopPos.x - 20
          : first.targetId.endsWith(":block") && hasBoth
            ? hopPos.x + 20
            : hopPos.x;
      const path: [number, number][] = [
        [exitX, hopBottom],
        [exitX, routeY],
        [t.x, routeY],
        [t.x, sinkTop],
      ];
      const sinkBottom = t.y + half;
      const labelStartY = sinkBottom + 14;
      const labelLines = buildGroupLabels(labels, t.x, labelStartY, "middle", sinkMaxW);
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
  let ly = contentBottom + 28;
  let lx = H_MARGIN;
  const legendMaxX = width - H_MARGIN;
  for (const [label, colorKey] of items) {
    if (lx + itemPitch > legendMaxX) {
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
    const noteY = legendBottom + 10;
    const text = narrow
      ? `+${total} more rule(s) — Routing page`
      : `+${total} more rule(s) — edit on Routing page`;
    truncatedNote = {
      x: H_MARGIN,
      y: noteY,
      text,
      textAnchor: "start",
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

function boxIntersectsSegment(
  box: LayoutBox,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  margin: number,
): boolean {
  const samples = 12;
  for (let i = 0; i <= samples; i++) {
    const t = i / samples;
    const x = ax + (bx - ax) * t;
    const y = ay + (by - ay) * t;
    if (pointInBox(x, y, box, margin)) {
      return true;
    }
  }
  return false;
}

/** True when any label collision box hits any routed path segment. */
export function labelBoxesIntersectEdgeSegments(layout: ChainTrafficLayout): boolean {
  const { labelBoxes } = collectLayoutCollisionTargets(layout);
  const segments = collectLayoutPathSegments(layout);

  for (const [ax, ay, bx, by] of segments) {
    for (const box of labelBoxes) {
      if (boxIntersectsSegment(box, ax, ay, bx, by, 1)) {
        return true;
      }
    }
  }
  return false;
}

function shrinkBox(box: LayoutBox, inset: number): LayoutBox {
  return {
    x: box.x + inset,
    y: box.y + inset,
    w: Math.max(0, box.w - 2 * inset),
    h: Math.max(0, box.h - 2 * inset),
  };
}

function pointInBoxStrictInterior(x: number, y: number, box: LayoutBox): boolean {
  return x > box.x && x < box.x + box.w && y > box.y && y < box.y + box.h;
}

export function segmentEntersAnyNodeInterior(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  nodeBoxes: Map<string, LayoutBox>,
): boolean {
  const samples = 16;
  for (let i = 0; i <= samples; i++) {
    const t = i / samples;
    const x = ax + (bx - ax) * t;
    const y = ay + (by - ay) * t;
    for (const box of nodeBoxes.values()) {
      const inner = shrinkBox(box, 1);
      if (inner.w <= 0 || inner.h <= 0) {
        continue;
      }
      if (pointInBoxStrictInterior(x, y, inner)) {
        return true;
      }
    }
  }
  return false;
}

export function segmentRunsAlongNodeBorder(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  box: LayoutBox,
): boolean {
  const eps = 1;
  if (Math.abs(ay - by) <= eps) {
    const y = (ay + by) / 2;
    const onTop = Math.abs(y - box.y) <= eps;
    const onBottom = Math.abs(y - (box.y + box.h)) <= eps;
    if (!onTop && !onBottom) {
      return false;
    }
    const segMinX = Math.min(ax, bx);
    const segMaxX = Math.max(ax, bx);
    const overlap = Math.min(segMaxX, box.x + box.w) - Math.max(segMinX, box.x);
    return overlap > 1;
  }
  if (Math.abs(ax - bx) <= eps) {
    const x = (ax + bx) / 2;
    const onLeft = Math.abs(x - box.x) <= eps;
    const onRight = Math.abs(x - (box.x + box.w)) <= eps;
    if (!onLeft && !onRight) {
      return false;
    }
    const segMinY = Math.min(ay, by);
    const segMaxY = Math.max(ay, by);
    const overlap = Math.min(segMaxY, box.y + box.h) - Math.max(segMinY, box.y);
    return overlap > 1;
  }
  return false;
}

export function segmentRunsAlongAnyNodeBorder(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  nodeBoxes: Map<string, LayoutBox>,
): boolean {
  for (const box of nodeBoxes.values()) {
    if (segmentRunsAlongNodeBorder(ax, ay, bx, by, box)) {
      return true;
    }
  }
  return false;
}

function axisAlignedCollinearOverlap(
  a1: number,
  a2: number,
  b1: number,
  b2: number,
): number {
  return Math.min(Math.max(a1, a2), Math.max(b1, b2)) - Math.max(Math.min(a1, a2), Math.min(b1, b2));
}

export function axisAlignedSegmentsOverlap(
  ax1: number,
  ay1: number,
  ax2: number,
  ay2: number,
  bx1: number,
  by1: number,
  bx2: number,
  by2: number,
): boolean {
  const eps = 1;
  if (Math.abs(ay1 - ay2) <= eps && Math.abs(by1 - by2) <= eps && Math.abs(ay1 - by1) <= eps) {
    const overlap = axisAlignedCollinearOverlap(ax1, ax2, bx1, bx2);
    return overlap > 1;
  }
  if (Math.abs(ax1 - ax2) <= eps && Math.abs(bx1 - bx2) <= eps && Math.abs(ax1 - bx1) <= eps) {
    const overlap = axisAlignedCollinearOverlap(ay1, ay2, by1, by2);
    return overlap > 1;
  }
  return false;
}

export function collectLayoutPathSegments(layout: ChainTrafficLayout): [number, number, number, number][] {
  const segments: [number, number, number, number][] = [];
  for (const group of layout.edgeGroups) {
    for (let i = 0; i < group.path.length - 1; i++) {
      const [ax, ay] = group.path[i]!;
      const [bx, by] = group.path[i + 1]!;
      segments.push([ax, ay, bx, by]);
    }
  }
  for (const [, path] of layout.backbonePaths) {
    for (let i = 0; i < path.length - 1; i++) {
      const [ax, ay] = path[i]!;
      const [bx, by] = path[i + 1]!;
      segments.push([ax, ay, bx, by]);
    }
  }
  return segments;
}

export function layoutPathsHaveCollinearOverlap(layout: ChainTrafficLayout): boolean {
  const segments = collectLayoutPathSegments(layout);
  for (let i = 0; i < segments.length; i++) {
    for (let j = i + 1; j < segments.length; j++) {
      const [ax1, ay1, ax2, ay2] = segments[i]!;
      const [bx1, by1, bx2, by2] = segments[j]!;
      if (axisAlignedSegmentsOverlap(ax1, ay1, ax2, ay2, bx1, by1, bx2, by2)) {
        return true;
      }
    }
  }
  return false;
}

export function pathViolatesNodeInteriorOrBorder(
  path: [number, number][],
  nodeBoxes: Map<string, LayoutBox>,
): boolean {
  for (let i = 0; i < path.length - 1; i++) {
    const [ax, ay] = path[i]!;
    const [bx, by] = path[i + 1]!;
    if (segmentEntersAnyNodeInterior(ax, ay, bx, by, nodeBoxes)) {
      return true;
    }
    if (segmentRunsAlongAnyNodeBorder(ax, ay, bx, by, nodeBoxes)) {
      return true;
    }
  }
  return false;
}

/** @deprecated Use labelBoxesIntersectEdgeSegments */
export function labelBoxesIntersectContinueLanes(layout: ChainTrafficLayout): boolean {
  return labelBoxesIntersectEdgeSegments(layout);
}

export function pointOnNodeBorder(
  x: number,
  y: number,
  box: LayoutBox,
  epsilon = 2,
): boolean {
  const onLeft = Math.abs(x - box.x) <= epsilon;
  const onRight = Math.abs(x - (box.x + box.w)) <= epsilon;
  const onTop = Math.abs(y - box.y) <= epsilon;
  const onBottom = Math.abs(y - (box.y + box.h)) <= epsilon;
  const inX = x >= box.x - epsilon && x <= box.x + box.w + epsilon;
  const inY = y >= box.y - epsilon && y <= box.y + box.h + epsilon;
  return (onLeft && inY) || (onRight && inY) || (onTop && inX) || (onBottom && inX);
}

export function pathEndpointsOnNodeBorders(
  path: [number, number][],
  sourceId: string,
  targetId: string,
  nodeBoxes: Map<string, LayoutBox>,
  epsilon = 2,
): boolean {
  if (path.length < 2) {
    return false;
  }
  const sourceBox = nodeBoxes.get(sourceId);
  const targetBox = nodeBoxes.get(targetId);
  if (!sourceBox || !targetBox) {
    return false;
  }
  const [sx, sy] = path[0]!;
  const [ex, ey] = path[path.length - 1]!;
  return (
    pointOnNodeBorder(sx, sy, sourceBox, epsilon) && pointOnNodeBorder(ex, ey, targetBox, epsilon)
  );
}

export function allLayoutPathsEndpointOnBorders(
  graph: ChainTrafficGraph,
  layout: ChainTrafficLayout,
): boolean {
  for (const group of layout.edgeGroups) {
    if (
      !pathEndpointsOnNodeBorders(
        group.path,
        group.sourceId,
        group.targetId,
        layout.nodeBoxes,
      )
    ) {
      return false;
    }
  }
  for (const link of graph.links) {
    if (link.variant !== "backbone") {
      continue;
    }
    const path = layout.backbonePaths.get(link.id);
    if (!path) {
      continue;
    }
    if (!pathEndpointsOnNodeBorders(path, link.sourceId, link.targetId, layout.nodeBoxes)) {
      return false;
    }
  }
  return true;
}

export function wideSinkCentersShareRow(layout: ChainTrafficLayout): boolean {
  if (layout.narrow) {
    return true;
  }
  const sinkYs: number[] = [];
  for (const [id, pos] of layout.positions) {
    if (id.startsWith("sink:")) {
      sinkYs.push(pos.y);
    }
  }
  if (sinkYs.length === 0) {
    return true;
  }
  const first = sinkYs[0]!;
  return sinkYs.every((y) => Math.abs(y - first) < 0.01);
}

export const WIDE_ENTRY_COLUMN_W = 90;
export const WIDE_HOP_COLUMN_W_DEFAULT = 150;
export const WIDE_HOP_COLUMN_W_DUAL_SINK = 250;

export function draftLayoutUsesNarrow(width: number, hopCount: number): boolean {
  const padding = 12;
  const colW = Math.min(150, (width - 2 * padding) / Math.max(hopCount + 1, 1));
  return colW < 120;
}