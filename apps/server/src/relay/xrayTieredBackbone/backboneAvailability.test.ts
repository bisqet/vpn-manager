import { describe, expect, test } from "bun:test";
import {
  buildWatchdogAdrulesPayload,
  computeBackboneChainStatus,
  computeBackboneTimeline24h,
  parseBackboneEventsJsonl,
  pruneBackboneEventsLines,
} from "./backboneAvailability";

describe("buildWatchdogAdrulesPayload", () => {
  test("includes all probe-tier rule tags and active-backbone", () => {
    const payload = buildWatchdogAdrulesPayload("tier2-xhttp-tls", {
      tiers: ["tier1-reality", "tier2-xhttp-tls", "tier3-hy2", "tier6-cdn"],
      forwardInboundTags: ["fwd-hy2", "fwd-tuic"],
    });
    const tags = payload.routing.rules.map((r) => r.ruleTag);
    expect(tags).toContain("probe-tier1");
    expect(tags).toContain("probe-tier2");
    expect(tags).toContain("probe-tier3");
    expect(tags).not.toContain("probe-tier6");
    expect(tags).toContain("active-backbone");
    expect(tags).toContain("active-probe-route");
    const active = payload.routing.rules.find((r) => r.ruleTag === "active-backbone") as {
      outboundTag: string;
      inboundTag: string[];
    };
    expect(active.outboundTag).toBe("tier2-xhttp-tls");
    expect(active.inboundTag).toEqual(["fwd-hy2", "fwd-tuic"]);
  });
});

describe("computeBackboneChainStatus", () => {
  test("open outage adds live downtime and flags ongoing", () => {
    const now = new Date("2030-06-15T12:00:00Z");
    const events = parseBackboneEventsJsonl(
      [
        '{"ts":"2030-06-15T11:50:00Z","type":"probe_ok","tier":"tier1-reality","latency_ms":42}',
        '{"ts":"2030-06-15T11:55:00Z","type":"outage_start","tier":"tier1-reality","reason":"active_probe"}',
      ].join("\n"),
    );
    const status = computeBackboneChainStatus({
      events,
      state: { active_tier: "tier1-reality", open_outage_started_at: "2030-06-15T11:55:00Z" },
      now,
    });
    expect(status.ongoing_outage).toBe(true);
    expect(status.status).toBe("outage");
    expect(status.downtime_seconds_24h).toBeGreaterThanOrEqual(300);
  });

  test("cdn_fallback is not outage", () => {
    const status = computeBackboneChainStatus({
      events: parseBackboneEventsJsonl(
        '{"ts":"2030-06-15T11:00:00Z","type":"heartbeat","tier":"tier6-cdn","latency_ms":null}\n',
      ),
      state: { active_tier: "tier6-cdn" },
      now: new Date("2030-06-15T12:00:00Z"),
    });
    expect(status.status).toBe("cdn_fallback");
    expect(status.ongoing_outage).toBe(false);
  });

  test("failover duration from outage_start to outage_end", () => {
    const events = parseBackboneEventsJsonl(
      [
        '{"ts":"2030-06-15T10:00:00Z","type":"probe_ok","tier":"tier1-reality","latency_ms":10}',
        '{"ts":"2030-06-15T10:05:00Z","type":"outage_start","tier":"tier1-reality","reason":"active_probe"}',
        '{"ts":"2030-06-15T10:07:00Z","type":"outage_end","tier":"tier1-reality","duration_s":120,"resolved_by":"failover"}',
        '{"ts":"2030-06-15T10:07:01Z","type":"probe_ok","tier":"tier3-hy2","latency_ms":22}',
      ].join("\n"),
    );
    const status = computeBackboneChainStatus({
      events,
      state: { active_tier: "tier3-hy2" },
      now: new Date("2030-06-15T12:00:00Z"),
    });
    expect(status.outage_count_24h).toBe(1);
    expect(status.downtime_seconds_24h).toBeGreaterThanOrEqual(120);
    expect(status.uptime_24h_pct).not.toBeNull();
    expect(Array.isArray(status.dynamic_tier_rank)).toBe(true);
    expect(Array.isArray(status.tier_stability)).toBe(true);
  });

  test("missing tier_stats in state yields computed rank without error", () => {
    const status = computeBackboneChainStatus({
      events: [],
      state: { active_tier: "tier5-reverse" },
      now: new Date("2030-06-01T12:00:00Z"),
    });
    expect(status.dynamic_tier_rank.length).toBeGreaterThan(0);
    expect(status.tier_stability.length).toBe(status.dynamic_tier_rank.length);
  });
});

describe("pruneBackboneEventsLines", () => {
  test("caps line count and drops old events", () => {
    const old = '{"ts":"2020-01-01T00:00:00Z","type":"heartbeat","tier":"tier1-reality"}';
    const recent = '{"ts":"2030-05-20T00:00:00Z","type":"heartbeat","tier":"tier1-reality"}';
    const pruned = pruneBackboneEventsLines([old, recent], {
      maxLines: 10,
      maxAgeDays: 30,
      nowMs: Date.parse("2030-06-01T00:00:00Z"),
    });
    expect(pruned).toEqual([recent]);
  });
});

describe("computeBackboneTimeline24h", () => {
  const now = Date.parse("2026-12-22T12:00:00Z");

  test("no_data before first event, ok after", () => {
    const tl = computeBackboneTimeline24h([{ ts: "2026-12-22T00:10:00Z", type: "probe_ok" }], now, null);
    expect(tl.length).toBe(48);
    expect(tl[0]!.start_ts).toBe("2026-12-21T12:00:00.000Z");
    expect(tl.filter((b) => b.status === "no_data").length).toBe(24);
    expect(tl[24]!.status).toBe("ok");
    expect(tl[47]!.status).toBe("ok");
  });

  test("outage spanning bucket boundary", () => {
    const tl = computeBackboneTimeline24h(
      [
        { ts: "2026-12-21T12:00:00Z", type: "probe_ok" },
        { ts: "2026-12-22T06:29:50Z", type: "outage_start" },
        { ts: "2026-12-22T06:30:12Z", type: "outage_end" },
      ],
      now,
      null,
    );
    const out = tl.filter((b) => b.status === "outage");
    expect(out.length).toBe(2);
    expect(out[0]!.downtime_s).toBe(10);
    expect(out[1]!.downtime_s).toBe(12);
    expect(out[0]!.outages).toBe(1);
    expect(tl.filter((b) => b.status === "ok").length).toBe(46);
  });

  test("ongoing outage marks last bucket", () => {
    const tl = computeBackboneTimeline24h([{ ts: "2026-12-21T12:00:00Z", type: "probe_ok" }], now, now - 60_000);
    expect(tl[47]!.status).toBe("outage");
    expect(tl[47]!.downtime_s).toBe(60);
  });
});