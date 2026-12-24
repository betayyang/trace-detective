#!/bin/sh
# One block of the v3 retest. Usage: RUN_DIR=... run_block.sh <picks name> <variants> [repeat]
# Paths were hard-coded to my machine when this ran; they are now arguments. Nothing else changed.
R="${RUN_DIR:?set RUN_DIR to the run directory (traces.jsonl, logs.jsonl, picks)}"
cd "$(dirname "$0")/../../.." || exit 1
SENTRY_ENVIRONMENT=otel-demo-v3-retest npx tsx --import ./src/agent/instrument.ts src/otel-demo/run-probe.ts \
  "$R/traces.jsonl" "$R/logs.jsonl" "$R/$1.json" "$R/results.json" "$2" "${3:-1}" 2>&1 | grep --line-buffered '^{\|imported\|Error'
