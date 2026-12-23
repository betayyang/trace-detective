#!/bin/sh
# One block of the v3 retest. Usage: run_block.sh <picks name> <variants> [repeat]
R=/Users/yangyang/otel-demo-probe/run3
cd /Users/yangyang/trace-detective || exit 1
SENTRY_ENVIRONMENT=otel-demo-v3-retest npx tsx --import ./src/agent/instrument.ts src/otel-demo/run-probe.ts \
  "$R/traces.jsonl" "$R/logs.jsonl" "$R/$1.json" "$R/results.json" "$2" "${3:-1}" 2>&1 | grep --line-buffered '^{\|imported\|Error'
