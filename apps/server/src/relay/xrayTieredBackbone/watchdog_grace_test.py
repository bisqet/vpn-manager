#!/usr/bin/env python3
"""Unit tests for tier5 failover grace helpers in watchdog.py."""
from __future__ import annotations

import os
import tempfile
import time
import unittest

import watchdog as wd


class WatchdogGraceTests(unittest.TestCase):
    def setUp(self) -> None:
        self._state = tempfile.TemporaryDirectory()
        self._orig_state = wd.STATE_DIR
        wd.STATE_DIR = self._state.name
        wd.GRACE_UNTIL_PATH = os.path.join(wd.STATE_DIR, "failover-grace-until")

    def tearDown(self) -> None:
        wd.STATE_DIR = self._orig_state
        self._state.cleanup()

    def test_bump_and_in_grace(self) -> None:
        wd.TIER5_GRACE_S = 30
        wd.bump_failover_grace()
        self.assertTrue(wd.in_tier5_failover_grace())

    def test_grace_expires(self) -> None:
        wd.TIER5_GRACE_S = 1
        wd.bump_failover_grace()
        time.sleep(1.1)
        self.assertFalse(wd.in_tier5_failover_grace())

    def test_missing_grace_file(self) -> None:
        self.assertFalse(wd.in_tier5_failover_grace())

    def test_corrupt_grace_file(self) -> None:
        os.makedirs(wd.STATE_DIR, exist_ok=True)
        with open(wd.GRACE_UNTIL_PATH, "w", encoding="utf-8") as f:
            f.write("not-a-number\n")
        self.assertFalse(wd.in_tier5_failover_grace())


if __name__ == "__main__":
    unittest.main()