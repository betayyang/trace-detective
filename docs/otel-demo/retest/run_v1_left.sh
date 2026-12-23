#!/bin/sh
# Step (3) of amendment 2: the five v1 picks that were left, one per process, 5 minutes apart.
# Stops before a run if the cap (12,000,000 input tokens, incl. 897,441 in failed attempts and 642,997 in the matrix) is reached.
B=docs/otel-demo/retest/run_block.sh; R=/Users/yangyang/otel-demo-probe/run3
cd /Users/yangyang/trace-detective || exit 1
for i in 1 2 3 4 5; do
  USED=$(python3 -c "import json;print(sum(x.get('inputTokens',0) for x in json.load(open('$R/results.json'))['rows'])+897441+642997)")
  echo "== v1 left $i $(date +%T) used=$USED"
  [ "$USED" -ge 12000000 ] && { echo "== CAP reached, stopping"; exit 1; }
  PROBE_MAX_ATTEMPTS=2 $B picks-v1-left-$i v1 1
  [ $i -lt 5 ] && sleep 300
done
echo "== done $(date +%T)"
