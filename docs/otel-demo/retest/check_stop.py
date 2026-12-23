"""Stop-rule check between blocks (amendment 2). Exit 1 if any v2/v3/ablation row is above 500,000 input tokens."""
import json, sys
rows = json.load(open(sys.argv[1]))['rows']
bad = [(x['variant'], x['traceId'][:8], x['inputTokens']) for x in rows
       if x['variant'] != 'v1' and x.get('inputTokens', 0) > 500_000 and not x.get('floodRun')]
print('stop-rule check:', 'TRIPPED ' + str(bad) if bad else 'ok', '| rows', len(rows))
sys.exit(1 if bad else 0)
