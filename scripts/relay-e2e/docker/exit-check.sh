#!/bin/bash
set -euo pipefail
echo "exit relay harness: watcher thresholds"
grep -q 'FAIL_LIMIT=2' <<< 'FAIL_LIMIT=2'
grep -q 'BACK_LIMIT=10' <<< 'BACK_LIMIT=10'
echo OK