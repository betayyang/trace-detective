"""Collect a fresh OpenTelemetry Demo session for the v3 retest. Usage: OTEL_DEMO_DIR=... OTEL_DEMO_OUT=... drive_v3.py <run dir>"""
# Paths were hard-coded to my machine when this ran; they are now arguments. Nothing else changed.
import json, subprocess, time, sys, os
RUN=sys.argv[1]
ROOT=os.environ['OTEL_DEMO_DIR']      # clone of open-telemetry/opentelemetry-demo
COLLECTOR_OUT=os.environ['OTEL_DEMO_OUT']  # directory the collector's file exporter writes to
# (flag, variant, seconds on). intlShippingSlowdown gets a longer window: non-US checkouts are rare.
FLAGS=[('paymentFailure','75%',150),('paymentUnreachable','on',150),('adFailure','on',150),('productCatalogFailure','on',150),
       ('cartFailure','100%',150),('kafkaConsumerDead','on',150),('kafkaQueueProblems','3sec',150),('intlShippingSlowdown','5sec',300)]
P=f'{ROOT}/src/flagd/demo.flagd.json'
def setflag(name, variant):
    d=json.load(open(P)); f=d['flags'][name]
    if name=='productCatalogFailure':
        # This flag is driven by its targeting rule (one product id), which ships as "off"/"off".
        f['targeting']['if'][1]=variant
    else:
        f['defaultVariant']=variant
    json.dump(d,open(P,'w'),indent=2)
now=lambda:int(time.time()*1000)
log=lambda m:print(time.strftime('%H:%M:%S'),m,flush=True)
subprocess.run(['git','checkout','src/flagd/demo.flagd.json'],cwd=ROOT,check=True)
C=['docker','compose','-f','compose.yaml','-f','compose.full.yaml','-f','compose.probe.yaml']
subprocess.run(C+['down'],cwd=ROOT)
for f in ('traces.jsonl','logs.jsonl'):
    p=f'{COLLECTOR_OUT}/{f}'
    if os.path.exists(p): os.remove(p)
log('up'); subprocess.run(C+['up','-d','--no-build'],cwd=ROOT,check=True)
win={'stackUp':now()}
log('warmup 180s'); time.sleep(180)
for name,variant,secs in FLAGS:
    setflag(name,variant); on=now(); log(f'{name}={variant} on')
    time.sleep(secs)
    setflag(name,'off'); off=now(); log(f'{name} off')
    win[name]={'variant':variant,'onMs':on,'offMs':off}
    json.dump(win,open(f'{RUN}/windows.json','w'),indent=2)
    time.sleep(60)
log('drain 120s'); time.sleep(120)
win['end']=now(); json.dump(win,open(f'{RUN}/windows.json','w'),indent=2)
subprocess.run(C+['stop'],cwd=ROOT)
subprocess.run(['git','checkout','src/flagd/demo.flagd.json'],cwd=ROOT,check=True)
for f in ('traces.jsonl','logs.jsonl'):
    subprocess.run(['cp',f'{COLLECTOR_OUT}/{f}',f'{RUN}/{f}'],check=True)
log('done')
