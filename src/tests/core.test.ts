import assert from 'node:assert/strict';
import test from 'node:test';
import { TraceStore } from '../otel-sandbox/store.js';
import { HELDOUT_SCENARIOS, SCENARIOS, createSandboxRuntime, scenariosForSuite, triggerScenario } from '../otel-sandbox/scenarios.js';
import {
  ToolLoopGuard,
  compactMessagesForNextTurn,
  estimateCostUsd,
  extractOrderId,
  extractTraceId,
  inferSuspectedService,
} from '../agent/detective.js';

test('Class A: tail-sampling drop has no parent spoiler, embeds integrity gap, and hides logs from traceId', async () => {
  const store = new TraceStore();
  const rt = createSandboxRuntime(store);
  const res = await triggerScenario(rt, 'missing-span-payment-timeout');

  assert.equal(res.droppedSpanCount, 1, 'payment-service span should be dropped by simulated tail sampler');
  const raw = store.getRawTrace(res.traceId);
  assert.ok(raw);
  const orderSpans = raw.filter((s) => s.serviceName === 'order-service');
  assert.ok(
    orderSpans.every((s) => !s.attributes['server.service.name'] && !s.attributes['peer.service']),
    'order-service must not name the dropped downstream peer',
  );
  const paymentLogs = store.queryLogs({ orderId: res.orderId, service: 'payment-service' });
  assert.ok(
    paymentLogs.every((l) => !/tail-sampl|span dropped/i.test(l.message)),
    'log text must not announce that the span was dropped',
  );

  const summary = store.getTraceSummary(res.traceId);
  assert.ok(summary);
  assert.equal(summary.integrity.isComplete, false, 'embedded integrity audit must flag missing span');
  assert.ok(summary.integrity.unexplainedGapMs >= 250, `expected embedded gap >= 250ms, got ${summary.integrity.unexplainedGapMs}ms`);
  assert.equal(summary.integrity.gapParentService, 'order-service');

  const traceScopedLogs = store.queryLogs({ traceId: res.traceId, service: 'payment-service' });
  assert.equal(traceScopedLogs.length, 0, 'legacy payment-service error log should not carry traceId');

  const orderScopedLogs = store.queryLogs({ orderId: res.orderId, service: 'payment-service', level: 'ERROR' });
  assert.ok(orderScopedLogs.length >= 1, 'payment-service error log must be discoverable via order.id correlation');
});

test('Class B: broken async traceparent creates green primary trace + disconnected orphan error trace', async () => {
  const store = new TraceStore();
  const rt = createSandboxRuntime(store);
  const res = await triggerScenario(rt, 'broken-async-inventory-deadlock');

  assert.equal(res.asyncBroken, true);
  assert.ok(res.secondaryTraceId && res.secondaryTraceId !== res.traceId, 'orphan trace must have distinct traceId');

  const primary = store.getTraceSummary(res.traceId);
  assert.ok(primary);
  assert.equal(primary.errorCount, 0, 'primary trace should look completely healthy (0 errors)');

  const completeness = store.inspectTraceCompleteness(res.traceId);
  assert.ok(completeness);
  assert.equal(completeness.isComplete, false, 'producer with no consumer and no link back must be flagged');
  const producer = completeness.asyncBoundaries.find((b) => b.destination === 'order.created');
  assert.equal(producer?.consumerResolution, 'unresolved');
  assert.deepEqual(primary.integrity.brokenAsyncOrderIds, [res.orderId]);

  const related = store.findRelatedTracesByAttribute('order.id', res.orderId);
  assert.equal(related.length, 2, 'order.id should correlate primary and orphan traces');
  const orphan = related.find((m) => m.traceId === res.secondaryTraceId);
  assert.ok(orphan?.hasErrors, 'orphan trace must contain the deadlock error');
  assert.equal(orphan?.isAsyncOrphan, true);
  assert.ok(orphan?.errorServices.includes('inventory-worker'));
});

test('Class C: compact summary strips >70% payload bloat compared to raw OTLP JSON', async () => {
  const store = new TraceStore();
  const rt = createSandboxRuntime(store);
  const res = await triggerScenario(rt, 'multi-turn-checkout-then-refund');

  const raw = store.getRawTrace(res.traceId);
  const summary = store.getTraceSummary(res.traceId);
  assert.ok(raw && summary);
  const rawBytes = Buffer.byteLength(JSON.stringify(raw), 'utf8');
  const summaryBytes = Buffer.byteLength(JSON.stringify(summary), 'utf8');

  assert.ok(rawBytes > 8000, `expected verbose raw OTLP > 8KB, got ${rawBytes}`);
  const reduction = 1 - summaryBytes / rawBytes;
  assert.ok(reduction > 0.7, `expected >70% reduction, got ${(reduction * 100).toFixed(1)}%`);
});

test('All 12 scenarios exist and healthy control passes completeness', async () => {
  assert.equal(SCENARIOS.length, 12);
  const store = new TraceStore();
  const rt = createSandboxRuntime(store);
  const res = await triggerScenario(rt, 'healthy-checkout');
  const completeness = store.inspectTraceCompleteness(res.traceId);
  assert.ok(completeness);
  assert.equal(completeness.isComplete, true);
  assert.equal(completeness.asyncBoundaries.length, 1, 'only the PRODUCER span is an async boundary');
  assert.equal(completeness.asyncBoundaries[0].consumerResolution, 'in-trace');
  assert.equal(store.getTraceSummary(res.traceId)?.errorCount, 0);
});

test('No scenario emits a fault label: detection must come from span structure', async () => {
  const store = new TraceStore();
  const rt = createSandboxRuntime(store);
  for (const sc of scenariosForSuite('all')) {
    await triggerScenario(rt, sc.metadata.id);
  }
  const forbidden = ['messaging.traceparent_propagated', 'span.local_work', 'rpc.peer.service', '_sim.tail_sample_drop'];
  for (const { traceId } of store.listTraces()) {
    for (const span of store.getRawTrace(traceId) ?? []) {
      for (const key of forbidden) {
        assert.equal(span.attributes[key], undefined, `${span.serviceName}/${span.name} leaks ${key}`);
      }
    }
  }
});

test('Producer whose consumer starts a new trace WITH a span link back is resolved, not broken', () => {
  const store = new TraceStore();
  const base = {
    status: { code: 'OK' as const },
    resourceAttributes: {},
    events: [],
  };
  store.addSpan({ ...base, traceId: 't1', spanId: 'p0', name: 'POST /pay', kind: 'SERVER', serviceName: 'api', startTimeMs: 0, endTimeMs: 30, durationMs: 30, attributes: { 'order.id': 'ord_1' } }, false);
  store.addSpan({ ...base, traceId: 't1', spanId: 'p1', parentSpanId: 'p0', name: 'publish ledger.entry', kind: 'PRODUCER', serviceName: 'api', startTimeMs: 5, endTimeMs: 10, durationMs: 5, attributes: { 'order.id': 'ord_1', 'messaging.destination.name': 'ledger.entry' } }, false);
  store.addSpan({ ...base, traceId: 't2', spanId: 'c1', name: 'process ledger.entry', kind: 'CONSUMER', serviceName: 'ledger-worker', startTimeMs: 50, endTimeMs: 80, durationMs: 30, attributes: {}, links: [{ traceId: 't1', spanId: 'p1' }] }, false);

  const summary = store.getTraceSummary('t1');
  assert.ok(summary);
  assert.equal(summary.integrity.isComplete, true);
  assert.deepEqual(summary.integrity.brokenAsyncOrderIds, []);
  assert.deepEqual(summary.integrity.linkedAsyncConsumers, [
    { destination: 'ledger.entry', consumerTraceId: 't2', consumerService: 'ledger-worker' },
  ]);
});

test('v2 message compaction shrinks prior-turn tool output without touching current turn', () => {
  const bigPayload = JSON.stringify({
    traceId: 'a'.repeat(32),
    spanCount: 14,
    isComplete: false,
    suspectedDroppedDownstream: ['payment-service'],
    padding: 'x'.repeat(2000),
  });
  const msgs = [
    { role: 'user' as const, content: 'Inspect trace A' },
    { role: 'tool' as const, tool_call_id: 'call_1', content: bigPayload },
    { role: 'assistant' as const, content: 'Done.' },
    { role: 'user' as const, content: 'Now inspect trace B' },
    { role: 'tool' as const, tool_call_id: 'call_2', content: bigPayload },
  ];
  const compacted = compactMessagesForNextTurn(msgs, 3);
  assert.ok(String(compacted[1].content).startsWith('[compacted prior-turn tool output;'));
  assert.ok(String(compacted[1].content).includes('payment-service'));
  assert.equal(compacted[4].content, bigPayload, 'current turn tool output must remain intact');
});

test('ID extraction and cost estimation helpers work accurately', () => {
  const tid = '0123456789abcdef0123456789abcdef';
  assert.equal(extractTraceId(`check trace ${tid} please`), tid);
  assert.equal(extractOrderId('order ord_1002_456 failed'), 'ord_1002_456');
  assert.ok(estimateCostUsd('qwen3-32b', 10000, 1000) > 0);
});

test('ToolLoopGuard trips on duplicate call and 3 consecutive empty tool outputs', () => {
  const dupGuard = new ToolLoopGuard();
  assert.equal(dupGuard.checkBeforeCall('query_service_logs', '{"service":"foo"}').blocked, false);
  assert.equal(dupGuard.checkBeforeCall('query_service_logs', '{"service":"foo"}').blocked, true);
  assert.equal(dupGuard.tripped, true);

  const emptyGuard = new ToolLoopGuard();
  for (const svc of ['a', 'b', 'c']) {
    assert.equal(emptyGuard.checkBeforeCall('query_service_logs', JSON.stringify({ service: svc })).blocked, false);
    emptyGuard.recordResult('{"count":0,"logs":[]}');
  }
  assert.equal(emptyGuard.checkBeforeCall('query_service_logs', '{"service":"d"}').blocked, true);
  assert.equal(emptyGuard.tripped, true);
});

test('inferSuspectedService prioritizes explicit root cause service over "no outage" disclaimers', () => {
  const sample = `### Suspected root cause service\n**\`search-service\`**\nNote: this is not a missing span or broken traceparent; no outage outside Redis fallback.`;
  assert.equal(inferSuspectedService(sample), 'search-service');
  assert.equal(
    inferSuspectedService('Root Cause Analysis: payment-service returned 401 InvalidHmacSignature. No outage in order-service.'),
    'payment-service',
  );
  assert.equal(inferSuspectedService('Healthy end-to-end trace with no backend outage.'), 'none');
});

test('Variants: v1/v2 presets keep the original tool sets; each ablation switches off exactly one fix', async () => {
  const { VARIANT_FEATURES, ALL_VARIANTS } = await import('../agent/variants.js');
  const { getToolDefinitions, V1_TOOL_DEFINITIONS, V2_TOOL_DEFINITIONS } = await import('../agent/tools.js');
  assert.equal(getToolDefinitions(VARIANT_FEATURES.v1), V1_TOOL_DEFINITIONS);
  assert.equal(getToolDefinitions(VARIANT_FEATURES.v2), V2_TOOL_DEFINITIONS);

  const v2 = VARIANT_FEATURES.v2;
  for (const variant of ALL_VARIANTS.filter((v) => v.startsWith('v2-no-'))) {
    const f = VARIANT_FEATURES[variant];
    const diff = (Object.keys(v2) as Array<keyof typeof v2>).filter((k) => f[k] !== v2[k]);
    assert.equal(diff.length, 1, `${variant} should differ from v2 in exactly one feature, got ${diff.join(',')}`);
  }

  const noCorr = getToolDefinitions(VARIANT_FEATURES['v2-no-correlation']).map((d) => d.function.name);
  assert.ok(!noCorr.includes('find_related_traces'));
  const logsDef = getToolDefinitions(VARIANT_FEATURES['v2-no-correlation']).find((d) => d.function.name === 'query_service_logs');
  assert.ok(logsDef && !JSON.stringify(logsDef).includes('order_id'));
});

test('countToolResult recognises empty 200 OK payloads', async () => {
  const { countToolResult } = await import('../agent/tools.js');
  assert.equal(countToolResult('{"count":0,"logs":[]}'), 0);
  assert.equal(countToolResult('{"attrKey":"order.id","matches":[]}'), 0);
  assert.equal(countToolResult('{"traceId":"x","spans":[{},{}]}'), 2);
  assert.equal(countToolResult('{"error":"HTTP 404"}'), undefined);
  assert.equal(countToolResult('not json'), undefined);
});

test('Held-out scenarios produce the intended structural signals (and nothing more)', async () => {
  assert.equal(HELDOUT_SCENARIOS.length, 5);
  assert.ok(HELDOUT_SCENARIOS.every((s) => s.metadata.suite === 'heldout' && s.groundTruth.strictService));
  const store = new TraceStore();
  const rt = createSandboxRuntime(store);
  const integrity = async (id: string) => {
    const res = await triggerScenario(rt, id);
    return { res, i: store.getTraceSummary(res.traceId)!.integrity, c: store.inspectTraceCompleteness(res.traceId)! };
  };

  const h1 = await integrity('heldout-healthy-sampled-gap');
  assert.equal(h1.i.gapParentService, 'catalog-service', 'healthy sampled span still leaves a gap');
  assert.equal(store.queryLogs({ orderId: h1.res.orderId, level: 'ERROR' }).length, 0, 'H1 has no error anywhere');

  const h2 = await integrity('heldout-linked-ledger-422');
  assert.equal(h2.i.isComplete, true, 'linked consumer = complete primary trace');
  assert.deepEqual(h2.i.brokenAsyncOrderIds, []);
  assert.equal(h2.i.linkedAsyncConsumers[0]?.consumerService, 'ledger-worker');
  assert.equal(h2.i.linkedAsyncConsumers[0]?.consumerTraceId, h2.res.secondaryTraceId);

  const h3 = await integrity('heldout-invoice-render-local-work');
  assert.equal(h3.i.gapParentService, 'order-service', 'local work looks like a gap to the heuristic');

  const h4 = await integrity('heldout-orphan-refund-message-id');
  assert.deepEqual(h4.i.brokenAsyncOrderIds, [h4.res.orderId]);
  assert.equal(store.findRelatedTracesByAttribute('order.id', h4.res.orderId).length, 1, 'orphan carries no order.id');
  const msgId = h4.c.asyncBoundaries[0].messageId!;
  assert.ok(store.findRelatedTracesByAttribute('messaging.message.id', msgId).some((m) => m.traceId === h4.res.secondaryTraceId));
  assert.equal(store.queryLogs({ orderId: h4.res.orderId, level: 'ERROR' }).length, 0, 'orphan log has no order id');

  const h5 = await integrity('heldout-dangling-child-payment');
  assert.equal(h5.c.danglingParentIds.length, 1);
  assert.equal(h5.c.danglingParentIds[0].service, 'payment-service');
  assert.equal(store.queryLogs({ orderId: h5.res.orderId, level: 'ERROR' }).length, 0, 'H5: span evidence only');
});

test('inferSuspectedService reads bold / code-formatted structured labels (real v2 answers)', async () => {
  const { inferSuspectedService } = await import('../agent/detective.js');
  // From docs/eval-results.json: the label is bold, the old parser fell through to body text
  assert.equal(
    inferSuspectedService('- **Suspected root cause service:** none (client-side validation failure)\n- **Failure mechanism:** The `order-service` `coupon.validate` span returned HTTP 400'),
    'none',
  );
  assert.equal(inferSuspectedService('The trace is complete and healthy.\n\n- **Suspected root cause service:** none\n- **Failure mechanism:** healthy'), 'none');
  assert.equal(
    inferSuspectedService('- The `webhook.verify_hmac` span (payment-service) failed\n\n- **Suspected root cause service:** `client` (Stripe webhook sender)'),
    'client',
  );
  assert.equal(inferSuspectedService('- **Suspected root cause service:** `ledger-worker`\n- **Failure mechanism:** HTTP 422'), 'ledger-worker');
  assert.equal(inferSuspectedService('**Suspected root cause service**: __refund-worker__'), 'refund-worker');
});

test('ToolLoopGuard dynamicHint lists untried correlation keys, omits exhausted ones, and allows a bounded pivot', () => {
  const guard = new ToolLoopGuard({ dynamicHint: true });
  const summaryPayload = JSON.stringify({
    traceId: 'trace_primary',
    businessKeys: { 'order.id': 'ord_1001_1' },
    spans: [
      {
        spanId: 's1',
        keyAttributes: {
          'order.id': 'ord_1001_1',
          'messaging.message.id': 'msg_abc123',
          'service.instance.id': 'order-svc-pod-1',
          'thread.id': '0',
        },
      },
    ],
  });

  // 1. Inspect summary — observes order.id and messaging.message.id (ignores service.instance.id / thread.id)
  assert.equal(guard.checkBeforeCall('get_trace_summary', '{"trace_id":"trace_primary"}').blocked, false);
  guard.recordResult(summaryPayload, 'get_trace_summary', '{"trace_id":"trace_primary"}');

  // 2. find_related_traces(order.id) returns ONLY the already-seen primary trace -> counts as empty + exhausts order.id
  const relArgs = JSON.stringify({ attr_key: 'order.id', attr_value: 'ord_1001_1' });
  assert.equal(guard.checkBeforeCall('find_related_traces', relArgs).blocked, false);
  guard.recordResult(JSON.stringify({ matches: [{ traceId: 'trace_primary' }] }), 'find_related_traces', relArgs);

  // 3. Two empty log queries reach emptyStreak === 3 and keep order.id exhausted
  const logArgs1 = JSON.stringify({ order_id: 'ord_1001_1', level: 'ERROR' });
  assert.equal(guard.checkBeforeCall('query_service_logs', logArgs1).blocked, false);
  guard.recordResult('{"count":0,"logs":[]}', 'query_service_logs', logArgs1);
  const logArgs2 = JSON.stringify({ order_id: 'ord_1001_1' });
  assert.equal(guard.checkBeforeCall('query_service_logs', logArgs2).blocked, false);
  guard.recordResult('{"count":0,"logs":[]}', 'query_service_logs', logArgs2);

  // 4. Another log guess is blocked with a hint listing messaging.message.id and omitting order.id
  const blocked = guard.checkBeforeCall('query_service_logs', '{"service":"refund-service"}');
  assert.equal(blocked.blocked, true);
  assert.equal(guard.tripped, true);
  assert.ok(blocked.reason?.includes('messaging.message.id=msg_abc123'), blocked.reason);
  assert.ok(!blocked.reason?.includes('order.id=ord_1001_1'), blocked.reason);
  assert.ok(!blocked.reason?.includes('service.instance.id'), blocked.reason);

  // 5. Bounded pivot using untried observed key IS allowed even while emptyStreak >= 3
  const pivotArgs = JSON.stringify({ attr_key: 'messaging.message.id', attr_value: 'msg_abc123' });
  assert.equal(guard.checkBeforeCall('find_related_traces', pivotArgs).blocked, false);
  // Returning a NEW traceId resets emptyStreak so follow-up calls are allowed
  guard.recordResult(
    JSON.stringify({ matches: [{ traceId: 'trace_primary' }, { traceId: 'trace_orphan' }] }),
    'find_related_traces',
    pivotArgs,
  );
  assert.equal(guard.checkBeforeCall('get_trace_summary', '{"trace_id":"trace_orphan"}').blocked, false);

  // 6. Negative check: if a pivot returns NO new traceId, the breaker stays latched and reports no untried keys
  const staleGuard = new ToolLoopGuard({ dynamicHint: true });
  staleGuard.checkBeforeCall('get_trace_summary', '{"trace_id":"trace_p"}');
  staleGuard.recordResult(summaryPayload.replace('trace_primary', 'trace_p'), 'get_trace_summary', '{"trace_id":"trace_p"}');
  staleGuard.checkBeforeCall('find_related_traces', relArgs);
  staleGuard.recordResult(JSON.stringify({ matches: [{ traceId: 'trace_p' }] }), 'find_related_traces', relArgs);
  staleGuard.checkBeforeCall('query_service_logs', logArgs1);
  staleGuard.recordResult('{"count":0,"logs":[]}', 'query_service_logs', logArgs1);
  staleGuard.checkBeforeCall('query_service_logs', logArgs2);
  staleGuard.recordResult('{"count":0,"logs":[]}', 'query_service_logs', logArgs2);
  assert.equal(staleGuard.checkBeforeCall('find_related_traces', pivotArgs).blocked, false);
  staleGuard.recordResult(JSON.stringify({ matches: [{ traceId: 'trace_p' }] }), 'find_related_traces', pivotArgs);
  const latched = staleGuard.checkBeforeCall('query_service_logs', '{"service":"refund-service"}');
  assert.equal(latched.blocked, true);
  assert.ok(latched.reason?.includes('No untried correlation keys remain'), latched.reason);

  // 7. Default v2 guard behavior remains unchanged (hardcoded order.id hint)
  const v2Guard = new ToolLoopGuard();
  for (const svc of ['a', 'b', 'c']) {
    v2Guard.checkBeforeCall('query_service_logs', JSON.stringify({ service: svc }));
    v2Guard.recordResult('{"count":0,"logs":[]}', 'query_service_logs', JSON.stringify({ service: svc }));
  }
  const v2Blocked = v2Guard.checkBeforeCall('query_service_logs', '{"service":"d"}');
  assert.equal(v2Blocked.blocked, true);
  assert.ok(v2Blocked.reason?.includes('use correlation by order.id.'), v2Blocked.reason);
});
