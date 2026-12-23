"""Pick 3 traces per flag exactly as PREREGISTRATION-V3.md says. Usage: pick_traces_v3.py <traces.jsonl> <run dir>"""
import json, sys
OUT=sys.argv[2]
win=json.load(open(f'{OUT}/windows.json'))
T={}
for line in open(sys.argv[1]):
    try: r=json.loads(line)
    except Exception: continue
    for rs in r.get('resourceSpans',[]):
        svc=next((a['value'].get('stringValue') for a in rs.get('resource',{}).get('attributes',[]) if a['key']=='service.name'),'?')
        for ss in rs.get('scopeSpans',[]):
            for s in ss.get('spans',[]):
                t=T.setdefault(s['traceId'],{'start':1e30,'end':0,'spans':[],'order':None})
                st=int(s['startTimeUnixNano'])/1e6; en=int(s['endTimeUnixNano'])/1e6
                t['start']=min(t['start'],st); t['end']=max(t['end'],en)
                err=s.get('status',{}).get('code')==2
                t['spans'].append((svc,s['name'],err))
                for a in s.get('attributes',[]):
                    if a['key']=='demo.order.id': t['order']=a['value'].get('stringValue')
isCheckout=lambda t:any('PlaceOrder' in n for _,n,_ in t['spans'])
anyErr=lambda t,pat=None:any(e and (pat is None or pat in n) for _,n,e in t['spans'])
P={
 'checkoutFailed':"A customer's checkout failed on the storefront (trace {t}). Find the root cause service and explain what happened.",
 'ads':"Ads failed to load on a storefront page (trace {t}). Find the root cause service and explain what happened.",
 'product':"A customer got an error on a product page (trace {t}). Find the root cause service and explain what happened.",
 'cart':"Order {o} was placed successfully (trace {t}), but the customer says the items are still in their cart. Find the root cause service and explain what happened.",
 'missing':"Order {o} was placed successfully (trace {t}), but downstream post-order processing for it only happened about two minutes later. Find the root cause service and explain what happened.",
 'late':"Order {o} was placed successfully (trace {t}), but downstream post-order processing for it is running minutes late. Find the root cause service and explain what happened.",
 'slow':"Checkout took {d} s for a customer (trace {t}), much slower than usual. Find the root cause service and explain what happened.",
}
SPEC=[
 ('paymentFailure','A',lambda t:isCheckout(t) and anyErr(t),'checkoutFailed',['payment']),
 ('paymentUnreachable','A',lambda t:isCheckout(t) and anyErr(t),'checkoutFailed',['payment']),
 ('adFailure','A',lambda t:anyErr(t,'AdService'),'ads',['ad']),
 ('productCatalogFailure','A',lambda t:anyErr(t,'GetProduct'),'product',['product-catalog']),
 ('cartFailure','A2',lambda t:isCheckout(t) and t['order'],'cart',['cart','valkey-cart']),
 ('kafkaConsumerDead','B',lambda t:isCheckout(t) and t['order'],'missing',['fraud-detection']),
 ('kafkaQueueProblems','B',lambda t:isCheckout(t) and t['order'],'late',['fraud-detection']),
 ('intlShippingSlowdown','B',lambda t:isCheckout(t) and t['end']-t['start']>5000,'slow',['shipping']),
]
picks=[]
for flag,cls,rule,pk,acc in SPEC:
    w=win[flag]
    cands=sorted([(t['start'],tid,t) for tid,t in T.items() if w['onMs']+10000<=t['start']<=w['offMs'] and rule(t)])
    print(flag,'candidates',len(cands))
    # kafkaQueueProblems: skip the first order after the flag turns on (its backlog has not built up yet)
    skip=1 if flag=='kafkaQueueProblems' else 0
    for st,tid,t in cands[skip:skip+3]:
        picks.append({'flag':flag,'class':cls,'traceId':tid,'orderId':t['order'],'accepted':acc,
          'prompt':P[pk].format(t=tid,o=t['order'],d=round((t['end']-t['start'])/1000,1))})
json.dump(picks,open(f'{OUT}/picks.json','w'),indent=2)
print(len(picks),'picks')
