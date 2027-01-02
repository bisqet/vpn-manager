"""Flap-free sticky auto backbone regime (deployed beside watchdog.py)."""
from __future__ import annotations

import json
import os
import time
from typing import Any

FREE_FAMILY = frozenset({"free1-ss2022", "free2-vless-tls", "free3-hy2", "free4-tuic", "free5-vless-grpc"})
CENSORED_FAMILY = frozenset(
    {
        "tier1-reality",
        "tier2-xhttp-tls",
        "tier3-hy2",
        "tier4-tuic",
        "tier5-reverse",
        "tier6-cdn",
    }
)
BOTH_FAMILY = frozenset({"tier3-hy2", "tier4-tuic"})

AUTO_REGIME_PATH = os.environ.get("AUTO_REGIME_PATH", "")

AUTO_FREE_PROBE_INTERVAL_S = int(os.environ.get("AUTO_FREE_PROBE_INTERVAL_S", "900"))
AUTO_UNLATCH_HOURS = float(os.environ.get("AUTO_UNLATCH_HOURS", "24"))
LATCH_BACKOFF_HOURS = (24, 72, 7 * 24, 14 * 24)
LATCH_REBLOCK_WINDOW_S = 7 * 86400


def _is_free(tier: str) -> bool:
    return tier in FREE_FAMILY or tier in BOTH_FAMILY


def _is_censored(tier: str) -> bool:
    return tier in CENSORED_FAMILY


def default_auto_regime() -> dict[str, Any]:
    return {
        "regime": "FREE_PREFERRED",
        "latched_at": None,
        "free_clean_probe_streak": 0,
        "last_free_probe_at": 0.0,
        "latch_backoff_level": 0,
        "last_unlatched_at": None,
    }


def load_auto_regime(state_dir: str) -> dict[str, Any]:
    path = AUTO_REGIME_PATH or os.path.join(state_dir, "auto_regime.json")
    if os.path.isfile(path):
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
            base = default_auto_regime()
            base.update(data if isinstance(data, dict) else {})
            return base
    return default_auto_regime()


def save_auto_regime(state_dir: str, data: dict[str, Any]) -> None:
    path = AUTO_REGIME_PATH or os.path.join(state_dir, "auto_regime.json")
    os.makedirs(state_dir, exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2)
        f.write("\n")
    os.replace(tmp, path)


def failover_order(regime: str, ladder: list[str]) -> list[str]:
    free = [t for t in ladder if _is_free(t)]
    cens = [t for t in ladder if _is_censored(t) and t != "tier6-cdn"]
    if regime == "CENSORED_LATCHED":
        return cens + free
    return free + cens


def required_clean_hours(level: int) -> float:
    idx = min(max(level, 0), len(LATCH_BACKOFF_HOURS) - 1)
    return float(LATCH_BACKOFF_HOURS[idx])


def record_free_probe(regime_doc: dict[str, Any], ok: bool, now: float) -> dict[str, Any]:
    if regime_doc.get("regime") != "CENSORED_LATCHED":
        return regime_doc
    last = float(regime_doc.get("last_free_probe_at") or 0)
    if now - last < AUTO_FREE_PROBE_INTERVAL_S:
        return regime_doc
    out = dict(regime_doc)
    out["last_free_probe_at"] = now
    if not ok:
        out["free_clean_probe_streak"] = 0
        return out
    out["free_clean_probe_streak"] = int(out.get("free_clean_probe_streak") or 0) + 1
    return out


def maybe_unlatch(regime_doc: dict[str, Any], now: float) -> tuple[dict[str, Any], bool]:
    if regime_doc.get("regime") != "CENSORED_LATCHED":
        return regime_doc, False
    level = int(regime_doc.get("latch_backoff_level") or 0)
    hours = max(AUTO_UNLATCH_HOURS, required_clean_hours(level))
    need = int((hours * 3600) / AUTO_FREE_PROBE_INTERVAL_S)
    if int(regime_doc.get("free_clean_probe_streak") or 0) < need:
        return regime_doc, False
    out = dict(regime_doc)
    out["regime"] = "FREE_PREFERRED"
    out["latched_at"] = None
    out["free_clean_probe_streak"] = 0
    out["last_unlatched_at"] = now
    return out, True


def latch_to_censored(regime_doc: dict[str, Any], now: float) -> dict[str, Any]:
    out = dict(regime_doc)
    if out.get("regime") == "FREE_PREFERRED":
        last_un = out.get("last_unlatched_at")
        if last_un is not None and now - float(last_un) <= LATCH_REBLOCK_WINDOW_S:
            out["latch_backoff_level"] = min(
                int(out.get("latch_backoff_level") or 0) + 1,
                len(LATCH_BACKOFF_HOURS) - 1,
            )
    out["regime"] = "CENSORED_LATCHED"
    out["latched_at"] = now
    out["free_clean_probe_streak"] = 0
    return out