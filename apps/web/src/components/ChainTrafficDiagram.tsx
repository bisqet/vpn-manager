import * as d3 from "d3";
import {
  forwardRef,
  useCallback,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { CSSProperties } from "react";
import {
  buildChainRoutingGraph,
  type ChainHopInput,
  type RoutingProfileInput,
} from "../chainTrafficGraph";
import {
  ENTRY_PILL,
  HOP_BOX,
  layoutChainTrafficGraph,
  SINK_BOX,
} from "../chainTrafficLayout";

export type ChainTrafficDiagramHandle = {
  resetView: () => void;
};

export type ChainTrafficDiagramProps = {
  diagramKey: string;
  width: number;
  hops: ChainHopInput[];
  routingByChainHopId: Map<number, RoutingProfileInput>;
  routingFailedChainHopIds: Set<number>;
  routingLoading: boolean;
  draftLabels?: string[];
  /** When true, omit the toolbar "Reset view" (e.g. modal renders its own). Default false. */
  hideInternalReset?: boolean;
};

const COLORS: Record<string, string> = {
  backbone: "#111827",
  continue: "#2563eb",
  direct: "#059669",
  block: "#b91c1c",
  text: "#374151",
  muted: "#6b7280",
};

function strokeForVariant(v: string): string {
  return COLORS[v] ?? COLORS.backbone;
}

function appendLinkLabelLine(
  parent: d3.Selection<SVGGElement, unknown, null, undefined>,
  line: {
    text: string;
    title: string;
    x: number;
    y: number;
    textAnchor: string;
    maxWidthPx: number;
  },
): void {
  const text = parent
    .append("text")
    .attr("x", line.x)
    .attr("y", line.y)
    .attr("text-anchor", line.textAnchor)
    .attr("fill", COLORS.muted)
    .attr("font-size", 9)
    .attr("paint-order", "stroke")
    .attr("stroke", "#ffffff")
    .attr("stroke-width", 4)
    .attr("stroke-linejoin", "round");
  text.append("title").text(line.title);
  const maxChars = Math.max(4, Math.floor((line.maxWidthPx - 6) / 5.2));
  text.text(line.text.length > maxChars ? `${line.text.slice(0, maxChars - 1)}…` : line.text);
}

const NARROW_DIAGRAM_MAX_WIDTH = 420;

function drawEntryPill(
  parent: d3.Selection<SVGGElement, unknown, null, undefined>,
  cx: number,
  cy: number,
): void {
  parent
    .append("rect")
    .attr("x", cx - ENTRY_PILL.w / 2)
    .attr("y", cy - ENTRY_PILL.h / 2)
    .attr("width", ENTRY_PILL.w)
    .attr("height", ENTRY_PILL.h)
    .attr("rx", ENTRY_PILL.h / 2)
    .attr("fill", COLORS.backbone);
  parent
    .append("text")
    .attr("x", cx)
    .attr("y", cy + 4)
    .attr("text-anchor", "middle")
    .attr("fill", "#fff")
    .attr("font-size", 10)
    .text("Entry");
}

export const ChainTrafficDiagram = forwardRef<
  ChainTrafficDiagramHandle,
  ChainTrafficDiagramProps
>(function ChainTrafficDiagram(
  {
    diagramKey,
    width,
    hops,
    routingByChainHopId,
    routingFailedChainHopIds,
    routingLoading,
    draftLabels,
    hideInternalReset = false,
  },
  ref,
) {
  const svgRef = useRef<SVGSVGElement | null>(null);
  const transformRef = useRef<d3.ZoomTransform>(d3.zoomIdentity);
  const prevDiagramKeyRef = useRef<string | null>(null);
  const zoomBehaviorRef = useRef<d3.ZoomBehavior<SVGSVGElement, unknown> | null>(null);
  const [svgHeight, setSvgHeight] = useState(240);

  const sortedHops = useMemo(() => [...hops].sort((a, b) => a.position - b.position), [hops]);

  const graph = useMemo(() => {
    if (sortedHops.length === 0) {
      return null;
    }
    return buildChainRoutingGraph(sortedHops, routingByChainHopId);
  }, [sortedHops, routingByChainHopId]);

  const layout = useMemo(() => {
    if (!graph || width <= 0) {
      return null;
    }
    return layoutChainTrafficGraph(graph, width);
  }, [graph, width]);

  const handleResetView = useCallback(() => {
    const svgEl = svgRef.current;
    const zoom = zoomBehaviorRef.current;
    if (!svgEl || !zoom) {
      transformRef.current = d3.zoomIdentity;
      return;
    }
    const svg = d3.select(svgEl);
    transformRef.current = d3.zoomIdentity;
    svg.call(zoom.transform, d3.zoomIdentity);
  }, []);

  useImperativeHandle(ref, () => ({ resetView: handleResetView }), [handleResetView]);

  useLayoutEffect(() => {
    const svgEl = svgRef.current;
    if (!svgEl || width <= 0) {
      return;
    }

    if (prevDiagramKeyRef.current !== diagramKey) {
      prevDiagramKeyRef.current = diagramKey;
      transformRef.current = d3.zoomIdentity;
    }

    const svg = d3.select(svgEl);
    svg.selectAll("*").remove();
    const zoomRoot = svg.append("g").attr("class", "chain-traffic-zoom-root");

    if (!graph && (!draftLabels || draftLabels.length === 0)) {
      setSvgHeight(48);
      zoomRoot
        .append("text")
        .attr("x", 12)
        .attr("y", 24)
        .attr("fill", COLORS.muted)
        .attr("font-size", 13)
        .text("Add hops to see traffic flow.");
    } else if (!graph && draftLabels && draftLabels.length > 0) {
      const padding = 12;
      const narrowDraft = width < NARROW_DIAGRAM_MAX_WIDTH;
      const hopCenterX = padding + HOP_BOX.w / 2;
      const colW = Math.min(150, (width - 2 * padding) / Math.max(draftLabels.length + 1, 1));
      const hopY = 72;
      const lastHopBottom = narrowDraft
        ? padding +
          ENTRY_PILL.h +
          12 +
          draftLabels.length * (HOP_BOX.h + 14) -
          14 +
          HOP_BOX.h / 2
        : hopY + 18;
      const height = narrowDraft ? lastHopBottom + 36 : 200;
      setSvgHeight(height);
      svg.attr("viewBox", `0 0 ${width} ${height}`);

      const linkGroup = zoomRoot.append("g").attr("class", "links");
      const nodeGroup = zoomRoot.append("g").attr("class", "nodes");

      if (narrowDraft) {
        let cy = padding + ENTRY_PILL.h / 2;
        drawEntryPill(nodeGroup, hopCenterX, cy);
        let prevBottom = cy + ENTRY_PILL.h / 2;
        draftLabels.forEach((label) => {
          cy = prevBottom + 14 + HOP_BOX.h / 2;
          const top = cy - HOP_BOX.h / 2;
          linkGroup
            .append("path")
            .attr(
              "d",
              d3
                .line<[number, number]>()
                .x((d) => d[0])
                .y((d) => d[1])([
                [hopCenterX, prevBottom],
                [hopCenterX, top],
              ]) ?? "",
            )
            .attr("fill", "none")
            .attr("stroke", COLORS.backbone)
            .attr("stroke-width", 2);
          nodeGroup
            .append("rect")
            .attr("x", hopCenterX - 52)
            .attr("y", top)
            .attr("width", 104)
            .attr("height", 36)
            .attr("rx", 8)
            .attr("fill", "#f9fafb")
            .attr("stroke", "#e5e7eb");
          nodeGroup
            .append("text")
            .attr("x", hopCenterX)
            .attr("y", cy + 4)
            .attr("text-anchor", "middle")
            .attr("fill", COLORS.text)
            .attr("font-size", 11)
            .text(label.length > 14 ? `${label.slice(0, 13)}…` : label);
          prevBottom = top + 36;
        });
      } else {
        drawEntryPill(nodeGroup, padding + colW * 0.5, hopY);
        draftLabels.forEach((label, i) => {
          const x = padding + colW * (i + 1.5);
          const prevX = i === 0 ? padding + colW * 0.5 : padding + colW * (i + 0.5);
          linkGroup
            .append("path")
            .attr(
              "d",
              d3
                .line<[number, number]>()
                .x((d) => d[0])
                .y((d) => d[1])([
                [prevX, hopY],
                [x, hopY],
              ]) ?? "",
            )
            .attr("fill", "none")
            .attr("stroke", COLORS.backbone)
            .attr("stroke-width", 2);
          nodeGroup
            .append("rect")
            .attr("x", x - 52)
            .attr("y", hopY - 18)
            .attr("width", 104)
            .attr("height", 36)
            .attr("rx", 8)
            .attr("fill", "#f9fafb")
            .attr("stroke", "#e5e7eb");
          nodeGroup
            .append("text")
            .attr("x", x)
            .attr("y", hopY + 4)
            .attr("text-anchor", "middle")
            .attr("fill", COLORS.text)
            .attr("font-size", 11)
            .text(label.length > 14 ? `${label.slice(0, 13)}…` : label);
        });
      }
      zoomRoot
        .append("text")
        .attr("x", padding)
        .attr("y", height - 12)
        .attr("fill", COLORS.muted)
        .attr("font-size", 12)
        .text("Save the chain to load per-hop routing on this diagram.");
    } else if (graph && layout) {
      const { positions, height, backbonePaths, edgeGroups, legendItems, truncatedNote } = layout;
      setSvgHeight(height);
      svg.attr("viewBox", `0 0 ${width} ${height}`);

      const linkGroup = zoomRoot.append("g").attr("class", "links");
      const nodeGroup = zoomRoot.append("g").attr("class", "nodes");
      const labelGroup = zoomRoot.append("g").attr("class", "labels");

      const line = d3
        .line<[number, number]>()
        .curve(d3.curveLinear)
        .x((d) => d[0])
        .y((d) => d[1]);

      for (const [, path] of backbonePaths) {
        linkGroup
          .append("path")
          .attr("d", line(path) ?? "")
          .attr("fill", "none")
          .attr("stroke", COLORS.backbone)
          .attr("stroke-width", 2.5)
          .attr("opacity", 0.9);
      }

      for (const group of edgeGroups) {
        linkGroup
          .append("path")
          .attr("d", line(group.path) ?? "")
          .attr("fill", "none")
          .attr("stroke", strokeForVariant(group.variant))
          .attr("stroke-width", 1.5)
          .attr("stroke-dasharray", "4 3")
          .attr("opacity", 0.9);
      }

      for (const node of graph.nodes) {
        const p = positions.get(node.id);
        if (!p) {
          continue;
        }
        if (node.kind === "entry") {
          drawEntryPill(nodeGroup, p.x, p.y);
        } else if (node.kind === "hop") {
          nodeGroup
            .append("rect")
            .attr("x", p.x - HOP_BOX.w / 2)
            .attr("y", p.y - HOP_BOX.h / 2)
            .attr("width", HOP_BOX.w)
            .attr("height", HOP_BOX.h)
            .attr("rx", 10)
            .attr("fill", node.chainHopId && routingFailedChainHopIds.has(node.chainHopId) ? "#fef2f2" : "#f9fafb")
            .attr("stroke", node.chainHopId && routingFailedChainHopIds.has(node.chainHopId) ? "#fecaca" : "#e5e7eb");
          nodeGroup
            .append("text")
            .attr("x", p.x)
            .attr("y", p.y - 2)
            .attr("text-anchor", "middle")
            .attr("fill", COLORS.text)
            .attr("font-size", 11)
            .attr("font-weight", 600)
            .text(node.label.length > 16 ? `${node.label.slice(0, 15)}…` : node.label);
          if (node.sublabel) {
            nodeGroup
              .append("text")
              .attr("x", p.x)
              .attr("y", p.y + 12)
              .attr("text-anchor", "middle")
              .attr("fill", COLORS.muted)
              .attr("font-size", 9)
              .text(node.sublabel);
          }
          if (node.chainHopId && routingFailedChainHopIds.has(node.chainHopId)) {
            nodeGroup
              .append("text")
              .attr("x", p.x)
              .attr("y", p.y + HOP_BOX.h / 2 + 14)
              .attr("text-anchor", "middle")
              .attr("fill", COLORS.block)
              .attr("font-size", 9)
              .text("Routing unavailable");
          }
        } else {
          const hopLabel =
            node.chainHopId !== undefined
              ? graph.nodes.find((x) => x.kind === "hop" && x.chainHopId === node.chainHopId)?.label
              : undefined;
          const sinkH = hopLabel ? SINK_BOX.hWithHop : SINK_BOX.h;
          nodeGroup
            .append("rect")
            .attr("x", p.x - SINK_BOX.w / 2)
            .attr("y", p.y - sinkH / 2)
            .attr("width", SINK_BOX.w)
            .attr("height", sinkH)
            .attr("rx", 8)
            .attr("fill", node.kind === "sink_direct" ? "#ecfdf5" : "#fef2f2")
            .attr("stroke", node.kind === "sink_direct" ? "#a7f3d0" : "#fecaca");
          nodeGroup
            .append("text")
            .attr("x", p.x)
            .attr("y", hopLabel ? p.y - 2 : p.y + 4)
            .attr("text-anchor", "middle")
            .attr("fill", COLORS.text)
            .attr("font-size", 11)
            .text(node.label);
          if (hopLabel) {
            nodeGroup
              .append("text")
              .attr("x", p.x)
              .attr("y", p.y + 11)
              .attr("text-anchor", "middle")
              .attr("fill", COLORS.muted)
              .attr("font-size", 8)
              .text(`hop: ${hopLabel.length > 12 ? `${hopLabel.slice(0, 11)}…` : hopLabel}`);
          }
        }
      }

      for (const group of edgeGroups) {
        for (const labelLine of group.labels) {
          appendLinkLabelLine(labelGroup, labelLine);
        }
      }

      const legendGroup = zoomRoot.append("g").attr("class", "legend");
      for (const item of legendItems) {
        legendGroup
          .append("circle")
          .attr("cx", item.x)
          .attr("cy", item.y)
          .attr("r", 4)
          .attr("fill", COLORS[item.colorKey] ?? COLORS.backbone);
        legendGroup
          .append("text")
          .attr("x", item.x + 10)
          .attr("y", item.y + 4)
          .attr("fill", COLORS.muted)
          .attr("font-size", 10)
          .text(item.label);
      }

      if (truncatedNote) {
        labelGroup
          .append("text")
          .attr("x", truncatedNote.x)
          .attr("y", truncatedNote.y)
          .attr("text-anchor", truncatedNote.textAnchor)
          .attr("fill", COLORS.muted)
          .attr("font-size", 10)
          .text(truncatedNote.text);
      }

      if (routingLoading) {
        zoomRoot
          .append("text")
          .attr("x", width - 12)
          .attr("y", 18)
          .attr("text-anchor", "end")
          .attr("fill", COLORS.muted)
          .attr("font-size", 11)
          .text("Loading routing…");
      }
    }

    const zoom = d3
      .zoom<SVGSVGElement, unknown>()
      .scaleExtent([0.35, 4])
      .on("zoom", (event) => {
        transformRef.current = event.transform;
        zoomRoot.attr("transform", event.transform.toString());
      });

    svg.call(zoom);
    zoomBehaviorRef.current = zoom;
    svg.call(zoom.transform, transformRef.current);
  }, [
    width,
    hops,
    routingByChainHopId,
    routingFailedChainHopIds,
    routingLoading,
    draftLabels,
    diagramKey,
    graph,
    layout,
  ]);

  const showDraftOnly = hops.length === 0 && !!draftLabels?.length;
  const showEmpty = hops.length === 0 && !draftLabels?.length;

  const outerStyle: CSSProperties = {
    width: "100%",
    minHeight: showEmpty ? 48 : showDraftOnly ? 200 : Math.max(220, svgHeight + 40),
    borderRadius: 14,
    border: "1px solid #e5e7eb",
    background: "#ffffff",
    overflow: "hidden",
  };

  return (
    <div style={outerStyle}>
      {!showEmpty && !hideInternalReset ? (
        <div style={{ display: "flex", justifyContent: "flex-end", padding: "8px 12px 0" }}>
          <button
            type="button"
            onClick={handleResetView}
            style={{
              padding: "4px 10px",
              borderRadius: "8px",
              fontSize: "0.8rem",
              fontWeight: 600,
              cursor: "pointer",
              border: "1px solid #d1d5db",
              background: "#ffffff",
              color: "#374151",
            }}
          >
            Reset view
          </button>
        </div>
      ) : null}
      <svg
        ref={svgRef}
        width={width}
        height={showEmpty ? 48 : showDraftOnly ? svgHeight || 200 : svgHeight}
        style={{ display: "block" }}
      />
    </div>
  );
});