"""Split picks.json into the per-block subsets named in PREREGISTRATION-V3.md. Usage: split_picks.py <run dir>"""
import json, sys
R=sys.argv[1]; p=json.load(open(f'{R}/picks.json'))
B=[x for x in p if x['class']=='B']
kqp=[x for x in p if x['flag']=='kafkaQueueProblems']
w=lambda n,v: (json.dump(v,open(f'{R}/{n}.json','w'),indent=2), print(n,len(v)))
w('picks-no-kqp',[x for x in p if x['flag']!='kafkaQueueProblems'])
w('picks-classB',B)
w('picks-classB-no-kqp',[x for x in B if x['flag']!='kafkaQueueProblems'])
w('picks-flood',kqp[:1])
