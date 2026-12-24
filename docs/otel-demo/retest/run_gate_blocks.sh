#!/bin/sh
# Step (1) of amendment 2: every gate block, with the stop-rule check after each. Usage: RUN_DIR=... run_gate_blocks.sh
# Paths were hard-coded to my machine when this ran; they are now arguments. Nothing else changed.
B=docs/otel-demo/retest/run_block.sh; R="${RUN_DIR:?set RUN_DIR to the run directory (traces.jsonl, logs.jsonl, picks)}"
cd "$(dirname "$0")/../../.." || exit 1
step() { echo "== $1 $(date +%T)"; shift; $B "$@"; python3 docs/otel-demo/retest/check_stop.py $R/results.json || { echo "== HALT $(date +%T)"; exit 1; }; }
step "v2 main" picks-no-kqp v2 1
step "v3 rep2" picks-classB v3 2
step "v3 rep3" picks-classB v3 3
step "v2 rep2" picks-classB-no-kqp v2 2
step "v2 rep3" picks-classB-no-kqp v2 3
step "ablations" picks-classB v3-no-lag,v3-no-rules 1
echo "== done $(date +%T)"
