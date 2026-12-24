"""Collect the first OpenTelemetry Demo session. Usage: OTEL_DEMO_DIR=... OTEL_DEMO_OUT=... drive.py <run dir>"""
# Paths were hard-coded to my machine when this ran; they are now arguments. Nothing else changed.
import json, subprocess, time, sys, os
RUN=sys.argv[1]
ROOT=os.environ['OTEL_DEMO_DIR']      # clone of open-telemetry/opentelemetry-demo
COLLECTOR_OUT=os.environ['OTEL_DEMO_OUT']  # directory the collector's file exporter writes to
FLAGS=[('paymentFailure','50%'),('paymentUnreachable','on'),('adFailure','on'),('productCatalogFailure','on'),
       ('cartFailure','100%'),('kafkaConsumerDead','on'),('kafkaQueueProblems','3sec'),('intlShippingSlowdown','5sec')]
P=f'{ROOT}/src/flagd/demo.flagd.json'
def setflag(name, variant):
    d=json.load(open(P)); d['flags'][name]['defaultVariant']=variant; json.dump(d,open(P,'w'),indent=2)
now=lambda:int(time.time()*1000)
log=lambda m:print(time.strftime('%H:%M:%S'),m,flush=True)
subprocess.run(['git','checkout','src/flagd/demo.flagd.json'],cwd=ROOT,check=True)
C=['docker','compose','-f','compose.yaml','-f','compose.full.yaml','-f','compose.probe.yaml']
subprocess.run(C+['down'],cwd=ROOT)
for f in ('traces.jsonl','logs.jsonl'):
    p=f'{COLLECTOR_OUT}/{f}'
    if os.path.exists(p): os.remove(p)
log('pulling'); subprocess.run(C+['pull','-q'],cwd=ROOT)
log('up'); subprocess.run(C+['up','-d','--no-build'],cwd=ROOT,check=True)
win={'stackUp':now()}
log('warmup 180s'); time.sleep(180)
for name,variant in FLAGS:
    setflag(name,variant); on=now(); log(f'{name}={variant} on')
    time.sleep(150)
    setflag(name,'off'); off=now(); log(f'{name} off')
    win[name]={'variant':variant,'onMs':on,'offMs':off}
    json.dump(win,open(f'{RUN}/windows.json','w'),indent=2)
    time.sleep(60)
win['end']=now(); json.dump(win,open(f'{RUN}/windows.json','w'),indent=2)
log('done')
