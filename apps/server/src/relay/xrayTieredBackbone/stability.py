"""Backbone tier stability scoring (deployed beside watchdog.py)."""
from __future__ import annotations

import math
from datetime import datetime, timezone
from typing import Any

CDN_TIER = "tier6-cdn"
SWITCH_MARGIN = 0.12
SWITCH_COOLDOWN_S = 600
FAIL_HALF_LIFE_S = 30 * 60


def utc_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def parse_iso_ts(ts: str | None) -> float | None:
    if not ts:
        return None
    try:
        s = ts.replace("Z", "+00:00")
        return datetime.fromisoformat(s).timestamp()
    except Exception:
        return None


def empty_tier_stats() -> dict[str, Any]:
    return {
        "probe_ok": 0.0,
        "probe_fail": 0.0,
        "active_failures": 0.0,
        "last_fail_at": None,
        "last_ok_at": None,
        "latency_ewma_ms": None,
        "last_standby_probe_at": None,
    }


def decay_counters(stats: dict[str, Any], factor: float = 0.995) -> dict[str, Any]:
    out = dict(stats)
    for key in ("probe_ok", "probe_fail", "active_failures"):
        out[key] = float(out.get(key) or 0) * factor
    return out


def normalize_tier_stats(raw: dict[str, Any] | None, direct_tiers: list[str]) -> dict[str, dict[str, Any]]:
    src = raw or {}
    out: dict[str, dict[str, Any]] = {}
    for tier in direct_tiers:
        base = empty_tier_stats()
        cur = src.get(tier) if isinstance(src.get(tier), dict) else {}
        base.update(cur)
        out[tier] = base
    return out


def record_probe(stats: dict[str, Any], ok: bool, latency_ms: float | None, now_iso: str) -> dict[str, Any]:
    nxt = decay_counters(stats)
    if ok:
        nxt["probe_ok"] = float(nxt.get("probe_ok") or 0) + 1
        nxt["last_ok_at"] = now_iso
        if latency_ms is not None:
            prev = nxt.get("latency_ewma_ms")
            nxt["latency_ewma_ms"] = latency_ms if prev is None else float(prev) * 0.8 + latency_ms * 0.2
    else:
        nxt["probe_fail"] = float(nxt.get("probe_fail") or 0) + 1
        nxt["last_fail_at"] = now_iso
    return nxt


def record_active_failure(stats: dict[str, Any], now_iso: str) -> dict[str, Any]:
    nxt = dict(stats)
    nxt["active_failures"] = float(nxt.get("active_failures") or 0) + 1
    nxt["last_fail_at"] = now_iso
    return nxt


def _default_rank(tier: str, default_ladder: list[str]) -> int:
    try:
        return default_ladder.index(tier)
    except ValueError:
        return 999


def score_tier(
    tier: str,
    stats: dict[str, Any],
    default_ladder: list[str],
    now_ts: float,
) -> float:
    probe_ok = float(stats.get("probe_ok") or 0)
    probe_fail = float(stats.get("probe_fail") or 0)
    total = probe_ok + probe_fail
    probe_rel = probe_ok / total if total > 0 else 0.55

    recency_factor = 1.0
    fail_ts = parse_iso_ts(stats.get("last_fail_at"))
    if fail_ts is not None:
        age_s = max(0.0, now_ts - fail_ts)
        recency_factor = 1.0 - 0.35 * math.exp((-age_s * math.log(2)) / FAIL_HALF_LIFE_S)

    active_penalty = min(0.35, float(stats.get("active_failures") or 0) * 0.04)
    latency_adj = 0.0
    lat = stats.get("latency_ewma_ms")
    if lat is not None and float(lat) > 0:
        latency_adj = max(0.0, min(0.08, 0.08 * (1 - float(lat) / 2500)))

    ladder_tie = (1 - _default_rank(tier, default_ladder) / 20) * 0.002
    return probe_rel * 0.55 + recency_factor * 0.35 - active_penalty + latency_adj + ladder_tie


def rank_direct_tiers(
    configured: list[str],
    stats_by_tier: dict[str, dict[str, Any]],
    default_ladder: list[str],
    now_ts: float,
) -> list[str]:
    direct = [t for t in configured if t != CDN_TIER]

    def sort_key(tier: str) -> tuple[float, int]:
        st = stats_by_tier.get(tier) or empty_tier_stats()
        return (-score_tier(tier, st, default_ladder, now_ts), _default_rank(tier, default_ladder))

    return sorted(direct, key=sort_key)


def should_promote(
    active: str,
    challenger: str,
    stats_by_tier: dict[str, dict[str, Any]],
    default_ladder: list[str],
    last_switch_at: str | None,
    now_ts: float,
) -> bool:
    a_st = stats_by_tier.get(active) or empty_tier_stats()
    c_st = stats_by_tier.get(challenger) or empty_tier_stats()
    a_score = score_tier(active, a_st, default_ladder, now_ts)
    c_score = score_tier(challenger, c_st, default_ladder, now_ts)
    if c_score <= a_score * (1 + SWITCH_MARGIN):
        return False
    sw = parse_iso_ts(last_switch_at)
    if sw is not None and now_ts - sw < SWITCH_COOLDOWN_S:
        return False
    return True


def recovery_candidates(dynamic_rank: list[str], active: str) -> list[str]:
    if active == CDN_TIER:
        return list(dynamic_rank)
    try:
        idx = dynamic_rank.index(active)
    except ValueError:
        return []
    if idx <= 0:
        return []
    return list(dynamic_rank[:idx])