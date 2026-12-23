"""Tables for RESULTS-V3-RETEST.md from results.json. Usage: summarize.py <results.json>"""
import json, sys
from collections import defaultdict
rows = json.load(open(sys.argv[1]))['rows']
NORM = {'payment-service': 'payment', 'frauddetection': 'fraud-detection', 'cart-service': 'cart'}
flags = []
for x in rows:
    if x['flag'] not in flags: flags.append(x['flag'])
V = ['v1', 'v2', 'v3', 'v3-no-lag', 'v3-no-rules']
agg = defaultdict(lambda: dict(n=0, p=0, mx=0, s=0, names=[]))
for x in rows:
    a = agg[(x['flag'], x['variant'])]
    a['n'] += 1; a['p'] += bool(x['pass']); a['mx'] = max(a['mx'], x['inputTokens']); a['s'] += x['inputTokens']; a['names'].append(x['named'])
print('| Flag | ' + ' | '.join(V) + ' |'); print('|---|' + '---|' * len(V))
for f in flags:
    print(f'| {f} | ' + ' | '.join(f"{agg[(f,v)]['p']}/{agg[(f,v)]['n']}" if (f, v) in agg else '-' for v in V) + ' |')
print()
print('| Variant | Runs | Strict passes | Input tokens | Max in one run |'); print('|---|---|---|---|---|')
for v in V:
    r = [x for x in rows if x['variant'] == v]
    if r: print(f"| {v} | {len(r)} | {sum(bool(x['pass']) for x in r)} | {sum(x['inputTokens'] for x in r):,} | {max(x['inputTokens'] for x in r):,} |")
print()
print('| Flag | Pick | Variant | Rep | Named | Pass | Input tokens | Tool calls | Guard | Sentry trace |'); print('|---|---|---|---|---|---|---|---|---|---|')
for x in sorted(rows, key=lambda x: (flags.index(x['flag']), x['traceId'], V.index(x['variant']), x['rep'])):
    print(f"| {x['flag']} | {x['traceId'][:8]} | {x['variant']} | {x['rep']} | {x['named']} | {'yes' if x['pass'] else 'no'} | {x['inputTokens']:,} | {x['toolCalls']} | {'guard' if x.get('guard') else 'step cap' if x.get('stepCap') else ''} | {(x.get('sentryTraceId') or '')[:8]} |")
