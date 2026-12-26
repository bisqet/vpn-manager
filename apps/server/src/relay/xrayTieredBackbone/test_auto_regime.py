#!/usr/bin/env python3
"""Unit tests for auto_regime.py (run: python3 -m unittest apps.server.src.relay...)."""
from __future__ import annotations

import os
import tempfile
import unittest

# Import from same directory as module under test
import sys

_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

import auto_regime as ar  # noqa: E402


class AutoRegimeTests(unittest.TestCase):
    def test_persistence_roundtrip(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            doc = ar.default_auto_regime()
            doc["regime"] = "CENSORED_LATCHED"
            ar.save_auto_regime(td, doc)
            loaded = ar.load_auto_regime(td)
            self.assertEqual(loaded["regime"], "CENSORED_LATCHED")

    def test_one_hour_does_not_unlatch(self) -> None:
        doc = ar.default_auto_regime()
        doc["regime"] = "CENSORED_LATCHED"
        doc = ar.record_free_probe(doc, True, 1000.0)
        out, unlatched = ar.maybe_unlatch(doc, 4600.0)
        self.assertFalse(unlatched)
        self.assertEqual(out["regime"], "CENSORED_LATCHED")

    def test_full_streak_unlatches(self) -> None:
        doc = ar.default_auto_regime()
        doc["regime"] = "CENSORED_LATCHED"
        hours = ar.required_clean_hours(0)
        need = int((hours * 3600) / ar.AUTO_FREE_PROBE_INTERVAL_S)
        now = 0.0
        for _ in range(need):
            now += ar.AUTO_FREE_PROBE_INTERVAL_S
            doc = ar.record_free_probe(doc, True, now)
        out, unlatched = ar.maybe_unlatch(doc, now)
        self.assertTrue(unlatched)
        self.assertEqual(out["regime"], "FREE_PREFERRED")


if __name__ == "__main__":
    unittest.main()