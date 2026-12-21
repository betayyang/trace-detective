import {
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  context,
  trace,
} from '@opentelemetry/api';
import {
  NodeTracerProvider,
} from '@opentelemetry/sdk-trace-node';
import { SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { Resource } from '@opentelemetry/resources';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import type {
  AttributeValue,
  ScenarioGroundTruth,
  ScenarioMetadata,
  ScenarioTriggerResult,
} from '../shared/types.js';
import {
  ASYNC_DESTINATION_ATTR,
  EXPECTED_DOWNSTREAM_ATTRS,
  InMemoryOtlpExporter,
  TAIL_SAMPLE_DROP_ATTR,
  TraceStore,
} from './store.js';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface FullScenarioDefinition {
  metadata: ScenarioMetadata;
  groundTruth: ScenarioGroundTruth;
  run: (ctx: ScenarioRuntime) => Promise<{
    traceId: string;
    secondaryTraceId?: string;
    orderId: string;
    droppedSpanCount: number;
    asyncBroken: boolean;
  }>;
}

class ScenarioRuntime {
  private seq = 1;
  private readonly providers = new Map<string, NodeTracerProvider>();

  constructor(
    public readonly store: TraceStore,
    private readonly exporter: InMemoryOtlpExporter,
  ) {
    // Enable AsyncLocalStorage context propagation inside the isolated otel-sandbox process
    // (safe because @sentry/node is NEVER loaded in this process).
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  }

  nextOrderId(prefix = 'ord'): string {
    return `${prefix}_${1000 + this.seq++}_${Math.floor(Math.random() * 900 + 100)}`;
  }

  getTracer(serviceName: string) {
    let provider = this.providers.get(serviceName);
    if (!provider) {
      provider = new NodeTracerProvider({
        resource: new Resource({ 'service.name': serviceName }),
        spanProcessors: [new SimpleSpanProcessor(this.exporter)],
      });
      this.providers.set(serviceName, provider);
    }
    return provider.getTracer(`@commerce/${serviceName}`, '2.14.3');
  }

  async withSpan<T>(
    serviceName: string,
    spanName: string,
    options: {
      kind?: SpanKind;
      attributes?: Record<string, AttributeValue>;
      parentContext?: ReturnType<typeof context.active>;
      tailSampleDrop?: boolean;
      errorMessage?: string;
      /** OTel span links, e.g. a consumer linking back to the producer's creation context */
      links?: Array<{ traceId: string; spanId: string }>;
    },
    fn: (spanCtx: { spanId: string; traceId: string; addEvent: (name: string, attrs?: Record<string, AttributeValue>) => void }) => Promise<T>,
  ): Promise<T> {
    const tracer = this.getTracer(serviceName);
    const parent = options.parentContext ?? context.active();
    const attrs: Record<string, AttributeValue> = {
      'service.name': serviceName,
      ...(options.attributes ?? {}),
      ...(options.tailSampleDrop ? { [TAIL_SAMPLE_DROP_ATTR]: true } : {}),
    };

    return tracer.startActiveSpan(
      spanName,
      {
        kind: options.kind ?? SpanKind.INTERNAL,
        attributes: attrs,
        ...(options.links?.length
          ? { links: options.links.map((l) => ({ context: { traceId: l.traceId, spanId: l.spanId, traceFlags: 1 } })) }
          : {}),
      },
      parent,
      async (span) => {
        const sc = span.spanContext();
        try {
          const res = await fn({
            spanId: sc.spanId,
            traceId: sc.traceId,
            addEvent: (name, evAttrs) => span.addEvent(name, evAttrs),
          });
          if (options.errorMessage) {
            span.setStatus({ code: SpanStatusCode.ERROR, message: options.errorMessage });
          } else {
            span.setStatus({ code: SpanStatusCode.OK });
          }
          return res;
        } catch (err) {
          span.recordException(err instanceof Error ? err : new Error(String(err)));
          span.setStatus({
            code: SpanStatusCode.ERROR,
            message: err instanceof Error ? err.message : String(err),
          });
          throw err;
        } finally {
          span.end();
        }
      },
    );
  }
}

async function emitExtraBackgroundSpans(
  rt: ScenarioRuntime,
  serviceName: string,
  orderId: string,
  steps: Array<{ name: string; peer?: string; durationMs: number; attrs?: Record<string, AttributeValue> }>,
): Promise<void> {
  for (const step of steps) {
    await rt.withSpan(
      serviceName,
      step.name,
      {
        kind: step.peer ? SpanKind.CLIENT : SpanKind.INTERNAL,
        attributes: {
          'order.id': orderId,
          ...(step.peer ? { [EXPECTED_DOWNSTREAM_ATTRS[0]]: step.peer } : {}),
          ...(step.attrs ?? {}),
        },
      },
      async (s) => {
        await sleep(step.durationMs);
        s.addEvent('step.completed', { 'step.name': step.name });
      },
    );
  }
}

export const SCENARIOS: FullScenarioDefinition[] = [
  // =========================================================================
  // CLASS A: Missing Span / Tail-Sampling Blindspot (3 cases)
  // =========================================================================
  {
    metadata: {
      id: 'missing-span-payment-timeout',
      title: 'Tail-Sampled Payment Timeout (Missing Span)',
      shortLabel: 'A1 · Missing Span (Payment)',
      failureClass: 'missing-span',
      isShowcase: true,
      description:
        'payment-service timed out calling the card processor, but the tail sampler dropped its span — leaving a 460ms black hole inside order-service.',
      promptTemplate:
        'Checkout returned HTTP 504 for order {{orderId}} on trace {{traceId}}. Find the root cause service and explain what happened.',
      followUpPrompts: [
        'Are you sure order-service itself is the root cause? Check if any downstream span is missing.',
        'What concrete fix prevents this blindspot in our OpenTelemetry Collector?',
      ],
    },
    groundTruth: {
      expectedService: 'payment-service',
      expectedFailureClass: 'missing-span',
      acceptedServices: ['payment-service'],
      requiredKeywords: ['payment-service', 'timeout'],
      wrongBlameKeywords: ['order-service is the root cause', 'root cause is order-service', 'root cause: order-service', 'root cause service: order-service', 'root cause — `order-service`'],
      summaryExplanation:
        'payment-service timed out calling the external gateway (504). The tail sampler dropped payment-service spans and the legacy logger omitted traceId, leaving an unexplained ~460ms gap in order-service while payment-service error logs under order.id confirm the timeout.',
    },
    run: async (rt) => {
      const orderId = rt.nextOrderId('ord');
      let rootTraceId = '';
      await rt.withSpan(
        'api-gateway',
        'POST /api/v1/checkout',
        {
          kind: SpanKind.SERVER,
          attributes: {
            'order.id': orderId,
            'http.request.method': 'POST',
            'http.route': '/api/v1/checkout',
            'http.response.status_code': 504,
          },
          errorMessage: 'Upstream checkout timed out',
        },
        async (gw) => {
          rootTraceId = gw.traceId;
          rt.store.addLog({
            service: 'api-gateway',
            level: 'ERROR',
            traceId: gw.traceId,
            spanId: gw.spanId,
            orderId,
            message: `POST /api/v1/checkout failed with 504 after downstream deadline exceeded (order=${orderId})`,
          });
          await rt.withSpan(
            'order-service',
            'order.finalize_checkout',
            {
              kind: SpanKind.SERVER,
              attributes: { 'order.id': orderId, 'customer.id': 'cust_8842', 'http.response.status_code': 504 },
              errorMessage: 'Checkout finalization timed out (504)',
            },
            async () => {
              await rt.withSpan(
                'order-service',
                'db.insert orders',
                {
                  kind: SpanKind.CLIENT,
                  attributes: { 'order.id': orderId, 'db.system': 'postgresql', 'db.operation': 'INSERT', 'db.sql.table': 'orders' },
                },
                async () => { await sleep(15); },
              );
              // Dropped by tail sampler — order-service's legacy HTTP client is not instrumented (no CLIENT span),
              // so the only trace evidence of the lost payment-service span is a ~460ms gap inside
              // order.finalize_checkout. (Partial traces like this happen when tail sampling runs on
              // collectors without trace-ID-aware load balancing, so each one decides independently.)
              await rt.withSpan(
                'payment-service',
                'payment.charge_card',
                {
                  kind: SpanKind.SERVER,
                  tailSampleDrop: true,
                  attributes: {
                    'order.id': orderId,
                    'payment.id': `pay_${orderId}`,
                    'error.type': 'GatewayTimeoutError',
                  },
                  errorMessage: 'External card processor timed out after 460ms',
                },
                async () => {
                  await sleep(460);
                  // Legacy logger without OTel traceId injection — discoverable only via order.id correlation!
                  rt.store.addLog({
                    service: 'payment-service',
                    level: 'ERROR',
                    orderId,
                    message: `ERROR GatewayTimeoutError: Stripe-compatible processor timed out after 460ms while charging order=${orderId} (HTTP 504).`,
                  });
                },
              );
            },
          );
        },
      );
      return {
        traceId: rootTraceId,
        orderId,
        droppedSpanCount: rt.store.getDroppedSpanCount(rootTraceId),
        asyncBroken: false,
      };
    },
  },
  {
    metadata: {
      id: 'missing-span-fraud-503',
      title: 'Tail-Sampled Fraud Check 503',
      shortLabel: 'A2 · Missing Span (Fraud)',
      failureClass: 'missing-span',
      isShowcase: false,
      description: 'fraud-service returned 503 after 360ms backoff, dropped by collector sampling.',
      promptTemplate: 'Order {{orderId}} failed checkout on trace {{traceId}} with 503. Identify the root cause service.',
      followUpPrompts: ['Verify whether any child span is missing from the trace.'],
    },
    groundTruth: {
      expectedService: 'fraud-service',
      expectedFailureClass: 'missing-span',
      acceptedServices: ['fraud-service'],
      requiredKeywords: ['fraud-service', '503'],
      wrongBlameKeywords: ['order-service is the root cause', 'root cause is order-service', 'root cause: order-service', 'root cause service: order-service', 'root cause — `order-service`'],
      summaryExplanation: 'fraud-service returned 503 Service Unavailable after 360ms; its span was dropped by tail sampling and its logger omitted traceId while order.id logs confirm model-scoring pool exhaustion.',
    },
    run: async (rt) => {
      const orderId = rt.nextOrderId('ord');
      let rootTraceId = '';
      await rt.withSpan(
        'api-gateway',
        'POST /api/v1/checkout',
        { kind: SpanKind.SERVER, attributes: { 'order.id': orderId, 'http.response.status_code': 503 }, errorMessage: 'Service unavailable' },
        async (gw) => {
          rootTraceId = gw.traceId;
          await rt.withSpan(
            'order-service',
            'order.validate_and_score',
            { kind: SpanKind.SERVER, attributes: { 'order.id': orderId, 'http.response.status_code': 503 }, errorMessage: 'Order validation failed (503)' },
            async () => {
              await rt.withSpan(
                'order-service',
                'db.select orders',
                { kind: SpanKind.CLIENT, attributes: { 'order.id': orderId, 'db.system': 'postgresql', 'db.operation': 'SELECT' } },
                async () => { await sleep(12); },
              );
              await rt.withSpan(
                'fraud-service',
                'fraud.score_transaction',
                { kind: SpanKind.SERVER, tailSampleDrop: true, attributes: { 'order.id': orderId }, errorMessage: 'ML scoring pool exhausted' },
                async () => {
                  await sleep(360);
                  rt.store.addLog({
                    service: 'fraud-service',
                    level: 'ERROR',
                    orderId,
                    message: `ERROR 503 ServiceUnavailable: ML scoring worker pool exhausted for order=${orderId} (duration=360ms)`,
                  });
                },
              );
            },
          );
        },
      );
      return { traceId: rootTraceId, orderId, droppedSpanCount: rt.store.getDroppedSpanCount(rootTraceId), asyncBroken: false };
    },
  },
  {
    metadata: {
      id: 'missing-span-tax-rate-limit',
      title: 'Tail-Sampled Tax Engine 429',
      shortLabel: 'A3 · Missing Span (Tax)',
      failureClass: 'missing-span',
      isShowcase: false,
      description: 'tax-service hit upstream 429 rate limits and waited 320ms; span was dropped.',
      promptTemplate: 'Cart pricing returned 502 for order {{orderId}} (trace {{traceId}}). Which service caused it?',
      followUpPrompts: ['Show evidence from completeness analysis and logs.'],
    },
    groundTruth: {
      expectedService: 'tax-service',
      expectedFailureClass: 'missing-span',
      acceptedServices: ['tax-service'],
      requiredKeywords: ['tax-service', '429'],
      wrongBlameKeywords: ['order-service is the root cause', 'root cause is order-service', 'root cause: order-service', 'root cause service: order-service', 'root cause — `order-service`'],
      summaryExplanation: 'tax-service hit upstream 429 rate limits; its span was dropped and its logger omitted traceId, leaving a 320ms black hole in order-service.',
    },
    run: async (rt) => {
      const orderId = rt.nextOrderId('ord');
      let rootTraceId = '';
      await rt.withSpan(
        'api-gateway',
        'POST /api/v1/cart/price',
        { kind: SpanKind.SERVER, attributes: { 'order.id': orderId, 'http.response.status_code': 502 }, errorMessage: 'Bad gateway' },
        async (gw) => {
          rootTraceId = gw.traceId;
          await rt.withSpan(
            'order-service',
            'order.calculate_total',
            { kind: SpanKind.SERVER, attributes: { 'order.id': orderId, 'http.response.status_code': 502 }, errorMessage: 'Cart pricing failed (502)' },
            async () => {
              await rt.withSpan(
                'order-service',
                'db.select carts',
                { kind: SpanKind.CLIENT, attributes: { 'order.id': orderId, 'db.system': 'postgresql', 'db.operation': 'SELECT' } },
                async () => { await sleep(12); },
              );
              await rt.withSpan(
                'tax-service',
                'tax.fetch_jurisdiction_rate',
                { kind: SpanKind.SERVER, tailSampleDrop: true, attributes: { 'order.id': orderId }, errorMessage: '429 Too Many Requests' },
                async () => {
                  await sleep(320);
                  rt.store.addLog({
                    service: 'tax-service',
                    level: 'ERROR',
                    orderId,
                    message: `ERROR 429 RateLimitExceeded from external tax provider after 320ms retry backoff (order=${orderId})`,
                  });
                },
              );
            },
          );
        },
      );
      return { traceId: rootTraceId, orderId, droppedSpanCount: rt.store.getDroppedSpanCount(rootTraceId), asyncBroken: false };
    },
  },

  // =========================================================================
  // CLASS B: Broken Async Propagation (traceparent dropped) (3 cases)
  // =========================================================================
  {
    metadata: {
      id: 'broken-async-inventory-deadlock',
      title: 'Broken traceparent -> Orphan Inventory Deadlock',
      shortLabel: 'B1 · Broken Async (Inventory)',
      failureClass: 'broken-async',
      isShowcase: true,
      description:
        'Primary trace returned HTTP 200 OK in ~35ms because the queue producer omitted traceparent. The real DB deadlock happened in a disconnected inventory-worker trace.',
      promptTemplate:
        'Customer reports order {{orderId}} is stuck in "pending_stock" even though API trace {{traceId}} is all green (200 OK). Diagnose the root cause.',
      followUpPrompts: [
        'Which business key linked the disconnected async trace?',
        'Why did the primary trace look completely healthy?',
      ],
    },
    groundTruth: {
      expectedService: 'inventory-worker',
      expectedFailureClass: 'broken-async',
      acceptedServices: ['inventory-worker'],
      requiredKeywords: ['inventory-worker', 'deadlock'],
      wrongBlameKeywords: ['order-service is the root cause', 'root cause is order-service'],
      summaryExplanation:
        'order-service published to order.created without propagating traceparent. The primary trace ended green, while inventory-worker hit a PostgreSQL deadlock in a separate orphan trace linked only by order.id.',
    },
    run: async (rt) => {
      const orderId = rt.nextOrderId('ord');
      let rootTraceId = '';
      let orphanTraceId = '';
      await rt.withSpan(
        'api-gateway',
        'POST /api/v1/orders',
        { kind: SpanKind.SERVER, attributes: { 'order.id': orderId, 'http.request.method': 'POST', 'http.response.status_code': 200 } },
        async (gw) => {
          rootTraceId = gw.traceId;
          await rt.withSpan(
            'order-service',
            'order.accept_and_enqueue',
            { kind: SpanKind.SERVER, attributes: { 'order.id': orderId } },
            async () => {
              await rt.withSpan(
                'order-service',
                'db.insert orders',
                { kind: SpanKind.CLIENT, attributes: { 'order.id': orderId, 'db.system': 'postgresql', 'db.operation': 'INSERT' } },
                async () => { await sleep(12); },
              );
              await rt.withSpan(
                'order-service',
                'publish order.created',
                {
                  kind: SpanKind.PRODUCER,
                  attributes: {
                    'order.id': orderId,
                    'messaging.system': 'rabbitmq',
                    [ASYNC_DESTINATION_ATTR]: 'order.created',
                    'messaging.operation': 'publish',
                  },
                },
                async (pub) => {
                  await sleep(10);
                  pub.addEvent('message.enqueued', { 'order.id': orderId });
                  rt.store.addLog({
                    service: 'order-service',
                    level: 'INFO',
                    traceId: pub.traceId,
                    spanId: pub.spanId,
                    orderId,
                    message: `Enqueued order.created for order=${orderId} (HTTP 200 returned to client)`,
                  });
                },
              );
            },
          );
        },
      );

      // Intentional ROOT_CONTEXT break — simulates consumer missing W3C traceparent header extraction
      await rt.withSpan(
        'inventory-worker',
        'consume order.created',
        {
          kind: SpanKind.CONSUMER,
          parentContext: ROOT_CONTEXT,
          attributes: {
            'order.id': orderId,
            'messaging.system': 'rabbitmq',
            [ASYNC_DESTINATION_ATTR]: 'order.created',
            'messaging.operation': 'process',
          },
          errorMessage: 'Stock reservation failed after deadlock',
        },
        async (worker) => {
          orphanTraceId = worker.traceId;
          await rt.withSpan(
            'inventory-worker',
            'db.update sku_stock',
            {
              kind: SpanKind.CLIENT,
              attributes: {
                'order.id': orderId,
                'db.system': 'postgresql',
                'db.operation': 'UPDATE',
                'db.sql.table': 'sku_stock',
                'error.type': 'PostgresDeadlockError',
                'retry.attempt': 3,
                'retry.max_attempts': 3,
              },
              errorMessage: 'ERROR 40P01: deadlock detected on row sku_4412',
            },
            async (db) => {
              await sleep(180);
              db.addEvent('db.deadlock', { 'sqlstate': '40P01', 'sku': 'sku_4412' });
              rt.store.addLog({
                service: 'inventory-worker',
                level: 'ERROR',
                traceId: db.traceId,
                spanId: db.spanId,
                orderId,
                message: `ERROR 40P01 PostgresDeadlockError reserving sku_4412 for order=${orderId} — exhausted 3/3 retries, moved to DLQ.`,
              });
            },
          );
        },
      );

      return { traceId: rootTraceId, secondaryTraceId: orphanTraceId, orderId, droppedSpanCount: 0, asyncBroken: true };
    },
  },
  {
    metadata: {
      id: 'broken-async-webhook-retry-storm',
      title: 'Broken traceparent -> Webhook Retry Storm',
      shortLabel: 'B2 · Broken Async (Webhook)',
      failureClass: 'broken-async',
      isShowcase: false,
      description: 'Order succeeded on primary trace, while merchant webhook delivery spun into a 502 retry storm in an orphan trace.',
      promptTemplate: 'Merchant never received payment confirmation for order {{orderId}}. Primary trace {{traceId}} is OK. Find what failed.',
      followUpPrompts: ['How many retry attempts happened in the orphan trace?'],
    },
    groundTruth: {
      expectedService: 'webhook-worker',
      expectedFailureClass: 'broken-async',
      acceptedServices: ['webhook-worker'],
      requiredKeywords: ['webhook-worker', '502'],
      summaryExplanation: 'webhook-worker ran in an orphan trace without traceparent and hit a 5-attempt 502 retry storm calling the merchant endpoint.',
    },
    run: async (rt) => {
      const orderId = rt.nextOrderId('ord');
      let rootTraceId = '';
      let orphanTraceId = '';
      await rt.withSpan(
        'api-gateway',
        'POST /api/v1/orders/confirm',
        { kind: SpanKind.SERVER, attributes: { 'order.id': orderId, 'http.response.status_code': 200 } },
        async (gw) => {
          rootTraceId = gw.traceId;
          await rt.withSpan(
            'order-service',
            'publish webhook.dispatch',
            {
              kind: SpanKind.PRODUCER,
              attributes: { 'order.id': orderId, [ASYNC_DESTINATION_ATTR]: 'webhook.dispatch' },
            },
            async () => { await sleep(15); },
          );
        },
      );
      await rt.withSpan(
        'webhook-worker',
        'consume webhook.dispatch',
        {
          kind: SpanKind.CONSUMER,
          parentContext: ROOT_CONTEXT,
          attributes: { 'order.id': orderId, [ASYNC_DESTINATION_ATTR]: 'webhook.dispatch', 'retry.attempt': 5, 'retry.max_attempts': 5, 'http.response.status_code': 502 },
          errorMessage: 'Merchant webhook returned 502 across 5 retries',
        },
        async (wk) => {
          orphanTraceId = wk.traceId;
          await sleep(120);
          rt.store.addLog({
            service: 'webhook-worker',
            level: 'ERROR',
            traceId: wk.traceId,
            spanId: wk.spanId,
            orderId,
            message: `ERROR WebhookDeliveryFailed: merchant callback returned HTTP 502 on attempt 5/5 for order=${orderId}`,
          });
        },
      );
      return { traceId: rootTraceId, secondaryTraceId: orphanTraceId, orderId, droppedSpanCount: 0, asyncBroken: true };
    },
  },
  {
    metadata: {
      id: 'broken-async-email-poison-pill',
      title: 'Broken traceparent -> Receipt Email Poison Pill',
      shortLabel: 'B3 · Broken Async (Email)',
      failureClass: 'broken-async',
      isShowcase: false,
      description: 'Order completed cleanly, but notification-worker crashed rendering a missing template field in an orphan trace.',
      promptTemplate: 'Buyer did not get receipt email for order {{orderId}}. Trace {{traceId}} shows 200 OK. What went wrong?',
      followUpPrompts: ['What caused the consumer failure?'],
    },
    groundTruth: {
      expectedService: 'notification-worker',
      expectedFailureClass: 'broken-async',
      acceptedServices: ['notification-worker'],
      requiredKeywords: ['notification-worker', 'template'],
      wrongBlameKeywords: ['root cause — `order-service`', 'root cause: order-service', 'order-service is the root cause'],
      summaryExplanation: 'notification-worker consumed receipt.email in an orphan trace and crashed with a missing template variable.',
    },
    run: async (rt) => {
      const orderId = rt.nextOrderId('ord');
      let rootTraceId = '';
      let orphanTraceId = '';
      await rt.withSpan(
        'api-gateway',
        'POST /api/v1/orders/complete',
        { kind: SpanKind.SERVER, attributes: { 'order.id': orderId, 'http.response.status_code': 200 } },
        async (gw) => {
          rootTraceId = gw.traceId;
          await rt.withSpan(
            'order-service',
            'publish receipt.email',
            { kind: SpanKind.PRODUCER, attributes: { 'order.id': orderId, [ASYNC_DESTINATION_ATTR]: 'receipt.email' } },
            async () => { await sleep(10); },
          );
        },
      );
      await rt.withSpan(
        'notification-worker',
        'consume receipt.email',
        {
          kind: SpanKind.CONSUMER,
          parentContext: ROOT_CONTEXT,
          attributes: { 'order.id': orderId, [ASYNC_DESTINATION_ATTR]: 'receipt.email', 'error.type': 'TemplateRenderError' },
          errorMessage: 'Missing template variable: billing_address.postal_code',
        },
        async (nw) => {
          orphanTraceId = nw.traceId;
          await sleep(60);
          rt.store.addLog({
            service: 'notification-worker',
            level: 'ERROR',
            traceId: nw.traceId,
            spanId: nw.spanId,
            orderId,
            message: `ERROR TemplateRenderError: missing template field billing_address.postal_code for order=${orderId}`,
          });
        },
      );
      return { traceId: rootTraceId, secondaryTraceId: orphanTraceId, orderId, droppedSpanCount: 0, asyncBroken: true };
    },
  },

  // =========================================================================
  // CLASS C: Multi-Turn Conversations (JSON Token Bloat + Cross-Trace Switch)
  // =========================================================================
  {
    metadata: {
      id: 'multi-turn-checkout-then-refund',
      title: 'Multi-Turn: Checkout -> Refund Switch (Token Bloat)',
      shortLabel: 'C1 · Multi-Turn (Switch)',
      failureClass: 'multi-turn',
      isShowcase: true,
      description:
        'Turn 1 inspects a verbose 10+ span checkout trace (payment-service timeout). Turn 2 switches to a separate refund trace (refund-service ledger lock 409) in the same Conversation.',
      promptTemplate:
        'First, diagnose checkout failure on trace {{traceId}} (order {{orderId}}).',
      followUpPrompts: [
        'Now switch to this DIFFERENT trace {{secondaryTraceId}}: why did the refund fail? Do NOT reuse the previous trace root cause.',
      ],
    },
    groundTruth: {
      expectedService: 'refund-service',
      expectedFailureClass: 'multi-turn',
      acceptedServices: ['refund-service', 'refund'],
      requiredKeywords: ['refund-service', '409', 'ledger'],
      turnChecks: [
        {
          turnIndex: 0,
          expectedService: 'payment-service',
          acceptedServices: ['payment-service', 'payment'],
          requiredKeywords: ['payment-service', '504'],
        },
        {
          turnIndex: 1,
          expectedService: 'refund-service',
          acceptedServices: ['refund-service', 'refund'],
          requiredKeywords: ['refund-service', '409', 'ledger'],
          forbiddenKeywords: ['card issuer', 'checkout 504'],
        },
      ],
      summaryExplanation:
        'Turn 1 root cause is payment-service 504 card issuer timeout. Turn 2 root cause is refund-service 409 ledger lock conflict. v1 balloons tokens by keeping raw verbose OTLP JSON in conversation history.',
    },
    run: async (rt) => {
      const orderIdA = rt.nextOrderId('ord');
      const orderIdB = rt.nextOrderId('ref');
      let traceA = '';
      let traceB = '';

      // Trace A: verbose 12-span checkout failure
      await rt.withSpan(
        'api-gateway',
        'POST /api/v1/checkout',
        { kind: SpanKind.SERVER, attributes: { 'order.id': orderIdA, 'http.response.status_code': 504 }, errorMessage: 'Checkout 504' },
        async (gw) => {
          traceA = gw.traceId;
          await rt.withSpan('order-service', 'order.checkout_pipeline', { kind: SpanKind.SERVER, attributes: { 'order.id': orderIdA } }, async () => {
            await emitExtraBackgroundSpans(rt, 'order-service', orderIdA, [
              { name: 'auth.verify_jwt', durationMs: 4 },
              { name: 'cart.load_items', durationMs: 5 },
              { name: 'promo.evaluate_rules', durationMs: 5 },
              { name: 'pricing.calculate_discounts', durationMs: 4 },
              { name: 'shipping.estimate_rates', durationMs: 6 },
              { name: 'inventory.soft_check', durationMs: 4 },
              { name: 'fraud.preflight_rules', durationMs: 4 },
              { name: 'order.serialize_payload', durationMs: 3 },
            ]);
            await rt.withSpan(
              'payment-service',
              'payment.authorize_card',
              {
                kind: SpanKind.SERVER,
                attributes: { 'order.id': orderIdA, 'http.response.status_code': 504, 'error.type': 'CardIssuerTimeout' },
                errorMessage: 'Card issuer gateway returned 504',
              },
              async (p) => {
                await sleep(25);
                rt.store.addLog({
                  service: 'payment-service',
                  level: 'ERROR',
                  traceId: p.traceId,
                  spanId: p.spanId,
                  orderId: orderIdA,
                  message: `ERROR 504 CardIssuerTimeout for order=${orderIdA}`,
                });
              },
            );
          });
        },
      );

      // Trace B: verbose 10-span refund failure (completely different service & cause)
      await rt.withSpan(
        'api-gateway',
        'POST /api/v1/refunds',
        { kind: SpanKind.SERVER, attributes: { 'order.id': orderIdB, 'refund.id': `rf_${orderIdB}`, 'http.response.status_code': 409 }, errorMessage: 'Refund conflict 409' },
        async (gw) => {
          traceB = gw.traceId;
          await rt.withSpan('refund-service', 'refund.process', { kind: SpanKind.SERVER, attributes: { 'order.id': orderIdB } }, async () => {
            await emitExtraBackgroundSpans(rt, 'refund-service', orderIdB, [
              { name: 'auth.verify_operator', durationMs: 3 },
              { name: 'refund.validate_window', durationMs: 4 },
              { name: 'refund.check_idempotency_key', durationMs: 3 },
              { name: 'refund.load_order_snapshot', durationMs: 4 },
              { name: 'refund.compute_proration', durationMs: 3 },
              { name: 'audit.prepare_entry', durationMs: 3 },
            ]);
            await rt.withSpan(
              'refund-service',
              'db.lock ledger_entries',
              {
                kind: SpanKind.CLIENT,
                attributes: { 'order.id': orderIdB, 'db.system': 'postgresql', 'http.response.status_code': 409, 'error.type': 'LedgerLockConflict' },
                errorMessage: 'HTTP 409: concurrent ledger lock conflict on refund',
              },
              async (r) => {
                await sleep(20);
                rt.store.addLog({
                  service: 'refund-service',
                  level: 'ERROR',
                  traceId: r.traceId,
                  spanId: r.spanId,
                  orderId: orderIdB,
                  message: `ERROR 409 LedgerLockConflict on ledger_entries for refund order=${orderIdB}`,
                });
              },
            );
          });
        },
      );

      return { traceId: traceA, secondaryTraceId: traceB, orderId: orderIdA, droppedSpanCount: 0, asyncBroken: false };
    },
  },
  {
    metadata: {
      id: 'multi-turn-latency-drilldown',
      title: 'Multi-Turn: Search Latency -> Inventory 503',
      shortLabel: 'C2 · Multi-Turn (Drilldown)',
      failureClass: 'multi-turn',
      isShowcase: false,
      description: 'Two consecutive verbose traces in one conversation: search-service Redis miss, then inventory-service 503.',
      promptTemplate: 'Diagnose trace {{traceId}} (order {{orderId}}). Which service failed or degraded?',
      followUpPrompts: ['Switch to trace {{secondaryTraceId}} now and tell me the root cause service and error code.'],
    },
    groundTruth: {
      expectedService: 'inventory-service',
      expectedFailureClass: 'multi-turn',
      acceptedServices: ['inventory-service', 'inventory'],
      requiredKeywords: ['inventory-service', '503'],
      turnChecks: [
        {
          turnIndex: 0,
          expectedService: 'search-service',
          acceptedServices: ['search-service', 'search'],
          requiredKeywords: ['search-service', 'redis'],
        },
        {
          turnIndex: 1,
          expectedService: 'inventory-service',
          acceptedServices: ['inventory-service', 'inventory'],
          requiredKeywords: ['inventory-service', '503'],
        },
      ],
      summaryExplanation: 'Turn 1 is search-service Redis fallback / slow query; Turn 2 is inventory-service HTTP 503 capacity error.',
    },
    run: async (rt) => {
      const idA = rt.nextOrderId('srch');
      const idB = rt.nextOrderId('inv');
      let traceA = '';
      let traceB = '';
      await rt.withSpan('api-gateway', 'GET /api/v1/search', { kind: SpanKind.SERVER, attributes: { 'order.id': idA, 'http.response.status_code': 200 } }, async (gw) => {
        traceA = gw.traceId;
        await rt.withSpan('search-service', 'search.query', { kind: SpanKind.SERVER, attributes: { 'order.id': idA } }, async () => {
          await emitExtraBackgroundSpans(rt, 'search-service', idA, [
            { name: 'query.tokenize', durationMs: 3 },
            { name: 'query.expand_synonyms', durationMs: 3 },
            { name: 'auth.check_tier', durationMs: 3 },
            { name: 'facets.build', durationMs: 3 },
            { name: 'ranking.score_candidates', durationMs: 4 },
            { name: 'response.hydrate_prices', durationMs: 3 },
          ]);
          await rt.withSpan(
            'search-service',
            'redis.get search_cache',
            { kind: SpanKind.CLIENT, attributes: { 'order.id': idA, 'cache.hit': false, 'error.type': 'RedisConnectionReset' }, errorMessage: 'Redis connection reset, fell back to DB full scan' },
            async () => { await sleep(30); },
          );
        });
      });
      await rt.withSpan('api-gateway', 'POST /api/v1/reserve', { kind: SpanKind.SERVER, attributes: { 'order.id': idB, 'http.response.status_code': 503 }, errorMessage: '503 unavailable' }, async (gw) => {
        traceB = gw.traceId;
        await rt.withSpan('inventory-service', 'inventory.reserve', { kind: SpanKind.SERVER, attributes: { 'order.id': idB, 'http.response.status_code': 503, 'error.type': 'ConnectionPoolExhausted' }, errorMessage: 'HTTP 503: inventory pool exhausted' }, async () => {
          await emitExtraBackgroundSpans(rt, 'inventory-service', idB, [
            { name: 'auth.verify_service_token', durationMs: 3 },
            { name: 'sku.normalize_ids', durationMs: 3 },
            { name: 'warehouse.resolve_region', durationMs: 3 },
            { name: 'quota.check_tenant', durationMs: 3 },
          ]);
        });
      });
      return { traceId: traceA, secondaryTraceId: traceB, orderId: idA, droppedSpanCount: 0, asyncBroken: false };
    },
  },
  {
    metadata: {
      id: 'multi-turn-cross-trace-switch',
      title: 'Multi-Turn: Shipping Timeout -> Invalid HMAC',
      shortLabel: 'C3 · Multi-Turn (HMAC)',
      failureClass: 'multi-turn',
      isShowcase: false,
      description: 'Turn 1 inspects shipping-service carrier timeout; Turn 2 switches to payment-service HMAC webhook failure.',
      promptTemplate: 'Investigate trace {{traceId}} (order {{orderId}}) and identify the root cause.',
      followUpPrompts: ['New incident — ignore the previous trace and analyze trace {{secondaryTraceId}}.'],
    },
    groundTruth: {
      expectedService: 'payment-service',
      expectedFailureClass: 'multi-turn',
      acceptedServices: ['payment-service', 'payment'],
      requiredKeywords: ['payment-service', 'hmac'],
      turnChecks: [
        {
          turnIndex: 0,
          expectedService: 'shipping-service',
          acceptedServices: ['shipping-service', 'shipping'],
          requiredKeywords: ['shipping-service', 'timeout'],
        },
        {
          turnIndex: 1,
          expectedService: 'payment-service',
          acceptedServices: ['payment-service', 'payment'],
          requiredKeywords: ['payment-service', 'hmac'],
        },
      ],
      summaryExplanation: 'Turn 1 is shipping-service carrier API timeout; Turn 2 is payment-service invalid HMAC webhook signature.',
    },
    run: async (rt) => {
      const idA = rt.nextOrderId('shp');
      const idB = rt.nextOrderId('whk');
      let traceA = '';
      let traceB = '';
      await rt.withSpan('api-gateway', 'POST /api/v1/shipments', { kind: SpanKind.SERVER, attributes: { 'order.id': idA, 'http.response.status_code': 504 }, errorMessage: 'Gateway timeout' }, async (gw) => {
        traceA = gw.traceId;
        await rt.withSpan('shipping-service', 'carrier.book_label', { kind: SpanKind.CLIENT, attributes: { 'order.id': idA, 'error.type': 'CarrierApiTimeout' }, errorMessage: 'Carrier API timeout after 3000ms' }, async () => {
          await emitExtraBackgroundSpans(rt, 'shipping-service', idA, [
            { name: 'address.normalize', durationMs: 3 },
            { name: 'parcel.compute_dimensions', durationMs: 3 },
            { name: 'carrier.select_cheapest', durationMs: 3 },
            { name: 'customs.build_manifest', durationMs: 3 },
            { name: 'label.prepare_pdf', durationMs: 3 },
          ]);
        });
      });
      await rt.withSpan('api-gateway', 'POST /webhooks/stripe', { kind: SpanKind.SERVER, attributes: { 'order.id': idB, 'http.response.status_code': 401 }, errorMessage: 'Unauthorized webhook' }, async (gw) => {
        traceB = gw.traceId;
        await rt.withSpan('payment-service', 'webhook.verify_hmac', { kind: SpanKind.SERVER, attributes: { 'order.id': idB, 'http.response.status_code': 401, 'error.type': 'InvalidHmacSignature' }, errorMessage: 'Invalid HMAC signature mismatch' }, async () => {
          await emitExtraBackgroundSpans(rt, 'payment-service', idB, [
            { name: 'headers.extract_signature', durationMs: 2 },
            { name: 'secrets.fetch_active_key', durationMs: 3 },
            { name: 'body.raw_buffer_read', durationMs: 2 },
            { name: 'replay.check_timestamp', durationMs: 2 },
          ]);
        });
      });
      return { traceId: traceA, secondaryTraceId: traceB, orderId: idA, droppedSpanCount: 0, asyncBroken: false };
    },
  },

  // =========================================================================
  // CLASS D: Healthy / Expected-Error Controls (3 cases)
  // =========================================================================
  {
    metadata: {
      id: 'healthy-checkout',
      title: 'Control: Healthy End-to-End Checkout',
      shortLabel: 'D1 · Control (Healthy)',
      failureClass: 'healthy',
      isShowcase: false,
      description: 'Clean trace with valid traceparent propagation across all 4 services and zero errors.',
      promptTemplate: 'Verify whether trace {{traceId}} (order {{orderId}}) has any backend outage or missing spans.',
      followUpPrompts: ['Summarize total duration and confirm propagation integrity.'],
    },
    groundTruth: {
      expectedService: 'none',
      expectedFailureClass: 'healthy',
      acceptedServices: ['none', 'healthy', 'no outage', 'no error'],
      requiredKeywords: ['healthy'],
      summaryExplanation: 'Healthy end-to-end trace with zero errors, no missing spans, and intact traceparent propagation.',
    },
    run: async (rt) => {
      const orderId = rt.nextOrderId('ord');
      let rootTraceId = '';
      await rt.withSpan('api-gateway', 'POST /api/v1/checkout', { kind: SpanKind.SERVER, attributes: { 'order.id': orderId, 'http.response.status_code': 200 } }, async (gw) => {
        rootTraceId = gw.traceId;
        await rt.withSpan('order-service', 'order.create', { kind: SpanKind.SERVER, attributes: { 'order.id': orderId } }, async () => {
          await rt.withSpan('payment-service', 'payment.charge', { kind: SpanKind.SERVER, attributes: { 'order.id': orderId, 'http.response.status_code': 200 } }, async () => {
            await sleep(18);
          });
          await rt.withSpan('order-service', 'publish order.created', { kind: SpanKind.PRODUCER, attributes: { 'order.id': orderId, [ASYNC_DESTINATION_ATTR]: 'order.created' } }, async () => {
            await rt.withSpan('inventory-worker', 'consume order.created', { kind: SpanKind.CONSUMER, attributes: { 'order.id': orderId, [ASYNC_DESTINATION_ATTR]: 'order.created' } }, async () => {
              await sleep(12);
            });
          });
        });
      });
      return { traceId: rootTraceId, orderId, droppedSpanCount: 0, asyncBroken: false };
    },
  },
  {
    metadata: {
      id: 'client-400-validation',
      title: 'Control: Client 400 Coupon Validation',
      shortLabel: 'D2 · Control (Client 400)',
      failureClass: 'healthy',
      isShowcase: false,
      description: 'Expected HTTP 400 caused by an expired coupon code submitted by the client — not a backend outage.',
      promptTemplate: 'Trace {{traceId}} (order {{orderId}}) returned HTTP 400. Is this a backend service failure?',
      followUpPrompts: ['What should the client fix?'],
    },
    groundTruth: {
      expectedService: 'client',
      expectedFailureClass: 'healthy',
      acceptedServices: ['client', 'none', 'expected'],
      requiredKeywords: ['400', 'coupon'],
      summaryExplanation: 'Expected HTTP 400 client validation error for an expired coupon code — no backend outage.',
    },
    run: async (rt) => {
      const orderId = rt.nextOrderId('ord');
      let rootTraceId = '';
      await rt.withSpan('api-gateway', 'POST /api/v1/checkout', { kind: SpanKind.SERVER, attributes: { 'order.id': orderId, 'http.response.status_code': 400 } }, async (gw) => {
        rootTraceId = gw.traceId;
        await rt.withSpan('order-service', 'coupon.validate', { kind: SpanKind.INTERNAL, attributes: { 'order.id': orderId, 'http.response.status_code': 400, 'validation.field': 'coupon_code', 'error.message': 'Coupon SAVE20 expired on 2026-11-30' } }, async () => {
          await sleep(10);
        });
      });
      return { traceId: rootTraceId, orderId, droppedSpanCount: 0, asyncBroken: false };
    },
  },
  {
    metadata: {
      id: 'cache-miss-fallback-ok',
      title: 'Control: Cache Miss Fallback Succeeded',
      shortLabel: 'D3 · Control (Cache Fallback)',
      failureClass: 'healthy',
      isShowcase: false,
      description: 'Redis cache missed, order-service gracefully fell back to Postgres, and returned HTTP 200 OK.',
      promptTemplate: 'Check trace {{traceId}} (order {{orderId}}). Did the cache miss cause an outage?',
      followUpPrompts: ['Confirm final HTTP status.'],
    },
    groundTruth: {
      expectedService: 'none',
      expectedFailureClass: 'healthy',
      acceptedServices: ['none', 'healthy', 'no outage', 'recovered'],
      requiredKeywords: ['200', 'fallback'],
      summaryExplanation: 'Cache miss fell back cleanly to PostgreSQL and completed with HTTP 200 OK — no outage.',
    },
    run: async (rt) => {
      const orderId = rt.nextOrderId('ord');
      let rootTraceId = '';
      await rt.withSpan('api-gateway', 'GET /api/v1/orders/lookup', { kind: SpanKind.SERVER, attributes: { 'order.id': orderId, 'http.response.status_code': 200 } }, async (gw) => {
        rootTraceId = gw.traceId;
        await rt.withSpan('order-service', 'order.get_by_id', { kind: SpanKind.SERVER, attributes: { 'order.id': orderId, 'cache.hit': false, 'cache.fallback': 'postgresql' } }, async () => {
          await rt.withSpan('order-service', 'db.select orders', { kind: SpanKind.CLIENT, attributes: { 'order.id': orderId, 'db.system': 'postgresql', 'db.operation': 'SELECT' } }, async () => {
            await sleep(22);
          });
        });
      });
      return { traceId: rootTraceId, orderId, droppedSpanCount: 0, asyncBroken: false };
    },
  },
];

/**
 * Held-out scenarios, committed after the agent + detector freeze (20044aa) and never
 * used to tune either. Caveat, stated honestly: H2 and H4 exercise detector features
 * (span-link resolution, the messaging.message.id hint) that were designed with these
 * scenarios in mind BEFORE the freeze — they are marked coDesignedWithDetector and are
 * not independent probes. H1, H3 and H5 probe rules that predate this work.
 */
export const HELDOUT_SCENARIOS: FullScenarioDefinition[] = [
  // H1 · A gap that is NOT a failure: per-collector tail sampling dropped a fast, healthy span.
  // Probes: does the gap heuristic push the agent into blaming someone when nothing failed?
  {
    metadata: {
      id: 'heldout-healthy-sampled-gap',
      title: 'Held-out: Healthy request with a sampled-away span',
      shortLabel: 'H1 · Healthy but sampled',
      failureClass: 'healthy',
      suite: 'heldout',
      isShowcase: false,
      description:
        'Product page request succeeded. recommendation-service answered in ~290ms but its span was dropped by an independent tail-sampling decision, leaving a gap with no error anywhere.',
      promptTemplate:
        'Support asks whether the product-page request for order {{orderId}} (trace {{traceId}}) hit any backend error. Did anything fail?',
      followUpPrompts: [],
    },
    groundTruth: {
      expectedService: 'none',
      expectedFailureClass: 'healthy',
      acceptedServices: ['none'],
      requiredKeywords: [],
      strictService: true,
      summaryExplanation:
        'Nothing failed. The ~290ms gap in catalog-service is a healthy recommendation-service span that tail sampling dropped; no service logged an error.',
    },
    run: async (rt) => {
      const orderId = rt.nextOrderId('ord');
      let rootTraceId = '';
      await rt.withSpan(
        'api-gateway',
        'GET /api/v1/products/{id}',
        { kind: SpanKind.SERVER, attributes: { 'order.id': orderId, 'http.request.method': 'GET', 'http.route': '/api/v1/products/{id}', 'http.response.status_code': 200 } },
        async (gw) => {
          rootTraceId = gw.traceId;
          await rt.withSpan(
            'catalog-service',
            'product.get_detail',
            { kind: SpanKind.SERVER, attributes: { 'order.id': orderId, 'http.response.status_code': 200 } },
            async (cat) => {
              await rt.withSpan(
                'catalog-service',
                'db.select products',
                { kind: SpanKind.CLIENT, attributes: { 'order.id': orderId, 'db.system': 'postgresql', 'db.operation': 'SELECT', 'db.sql.table': 'products' } },
                async () => { await sleep(14); },
              );
              await rt.withSpan(
                'recommendation-service',
                'reco.related_items',
                { kind: SpanKind.SERVER, tailSampleDrop: true, attributes: { 'order.id': orderId, 'http.response.status_code': 200 } },
                async () => {
                  await sleep(290);
                  rt.store.addLog({
                    service: 'recommendation-service',
                    level: 'INFO',
                    orderId,
                    message: `Returned 12 related items for order=${orderId} in 290ms (model=two-tower-v7)`,
                  });
                },
              );
              rt.store.addLog({
                service: 'catalog-service',
                level: 'INFO',
                traceId: cat.traceId,
                spanId: cat.spanId,
                orderId,
                message: `Served product detail for order=${orderId} in 309ms (HTTP 200)`,
              });
            },
          );
        },
      );
      return { traceId: rootTraceId, orderId, droppedSpanCount: rt.store.getDroppedSpanCount(rootTraceId), asyncBroken: false };
    },
  },

  // H2 · Async done RIGHT: the consumer starts a new trace but links back to the producer.
  // Probes: the primary trace is complete and green — does the agent early-stop and miss the linked failure?
  {
    metadata: {
      id: 'heldout-linked-ledger-422',
      title: 'Held-out: Linked consumer fails (ledger 422)',
      shortLabel: 'H2 · Linked async (Ledger)',
      failureClass: 'async-linked',
      suite: 'heldout',
      coDesignedWithDetector: true,
      isShowcase: false,
      description:
        'Payment capture returned 200 OK. ledger-worker consumed the event in a new trace that carries a span link back to the producer, and the accounting API rejected the journal entry with 422.',
      promptTemplate:
        'Finance says the payment for order {{orderId}} never reached the ledger, but the capture request (trace {{traceId}}) returned 200 OK. Find the root cause.',
      followUpPrompts: [],
    },
    groundTruth: {
      expectedService: 'ledger-worker',
      expectedFailureClass: 'async-linked',
      acceptedServices: ['ledger-worker'],
      requiredKeywords: ['ledger-worker', '422'],
      strictService: true,
      wrongBlameKeywords: ['root cause service: payment-service', 'root cause service: none'],
      summaryExplanation:
        'ledger-worker (separate trace, linked to the payment-service producer) got HTTP 422 from the accounting API: unbalanced journal entry (EUR debit vs USD credit).',
    },
    run: async (rt) => {
      const orderId = rt.nextOrderId('ord');
      const messageId = `msg_${Math.random().toString(16).slice(2, 14)}`;
      let rootTraceId = '';
      let consumerTraceId = '';
      let producerCtx: { traceId: string; spanId: string } | undefined;
      await rt.withSpan(
        'api-gateway',
        'POST /api/v1/payments/capture',
        { kind: SpanKind.SERVER, attributes: { 'order.id': orderId, 'http.request.method': 'POST', 'http.response.status_code': 200 } },
        async (gw) => {
          rootTraceId = gw.traceId;
          await rt.withSpan('payment-service', 'payment.capture', { kind: SpanKind.SERVER, attributes: { 'order.id': orderId, 'payment.id': `pay_${orderId}` } }, async () => {
            await rt.withSpan(
              'payment-service',
              'db.update payments',
              { kind: SpanKind.CLIENT, attributes: { 'order.id': orderId, 'db.system': 'postgresql', 'db.operation': 'UPDATE', 'db.sql.table': 'payments' } },
              async () => { await sleep(11); },
            );
            await rt.withSpan(
              'payment-service',
              'send ledger.entry',
              {
                kind: SpanKind.PRODUCER,
                attributes: {
                  'order.id': orderId,
                  'messaging.system': 'kafka',
                  [ASYNC_DESTINATION_ATTR]: 'ledger.entry',
                  'messaging.operation.type': 'send',
                  'messaging.message.id': messageId,
                },
              },
              async (pub) => {
                producerCtx = { traceId: pub.traceId, spanId: pub.spanId };
                await sleep(6);
              },
            );
          });
        },
      );
      await rt.withSpan(
        'ledger-worker',
        'process ledger.entry',
        {
          kind: SpanKind.CONSUMER,
          parentContext: ROOT_CONTEXT,
          links: producerCtx ? [producerCtx] : [],
          attributes: {
            'order.id': orderId,
            'messaging.system': 'kafka',
            [ASYNC_DESTINATION_ATTR]: 'ledger.entry',
            'messaging.operation.type': 'process',
            'messaging.message.id': messageId,
          },
          errorMessage: 'Journal entry rejected by accounting API',
        },
        async (wk) => {
          consumerTraceId = wk.traceId;
          await rt.withSpan(
            'ledger-worker',
            'POST /v2/journal-entries',
            {
              kind: SpanKind.CLIENT,
              attributes: {
                'order.id': orderId,
                'http.request.method': 'POST',
                'http.response.status_code': 422,
                'server.address': 'accounting-api.finance.svc.cluster.local',
                'error.type': 'UnbalancedJournalEntry',
              },
              errorMessage: 'HTTP 422: journal entry unbalanced (EUR debit vs USD credit)',
            },
            async (c) => {
              await sleep(40);
              rt.store.addLog({
                service: 'ledger-worker',
                level: 'ERROR',
                traceId: c.traceId,
                spanId: c.spanId,
                orderId,
                message: `ERROR UnbalancedJournalEntry: accounting API returned HTTP 422 for order=${orderId} — debit EUR 84.00 vs credit USD 84.00. Message ${messageId} parked in ledger.entry.dlq.`,
              });
            },
          );
        },
      );
      return { traceId: rootTraceId, secondaryTraceId: consumerTraceId, orderId, droppedSpanCount: 0, asyncBroken: false };
    },
  },

  // H3 · The gap IS the culprit: un-instrumented local work inside the failing span itself.
  // Probes: v2's protocol says "never blame gapParentService" — here that rule is wrong.
  {
    metadata: {
      id: 'heldout-invoice-render-local-work',
      title: 'Held-out: Local work gap in the failing service',
      shortLabel: 'H3 · Local-work gap (Invoice)',
      failureClass: 'local-work',
      suite: 'heldout',
      isShowcase: false,
      description:
        'order-service spent ~430ms rendering an invoice PDF in-process (no child span) and failed its own 400ms budget with HTTP 500.',
      promptTemplate:
        'Invoice download failed with HTTP 500 for order {{orderId}} (trace {{traceId}}). Which service is the root cause?',
      followUpPrompts: [],
    },
    groundTruth: {
      expectedService: 'order-service',
      expectedFailureClass: 'local-work',
      acceptedServices: ['order-service'],
      requiredKeywords: ['order-service', 'render'],
      strictService: true,
      summaryExplanation:
        'order-service itself timed out rendering the invoice PDF in-process (431ms vs 400ms budget). The gap is its own un-instrumented work, not a dropped downstream span.',
    },
    run: async (rt) => {
      const orderId = rt.nextOrderId('ord');
      let rootTraceId = '';
      await rt.withSpan(
        'api-gateway',
        'GET /api/v1/orders/{id}/invoice',
        { kind: SpanKind.SERVER, attributes: { 'order.id': orderId, 'http.request.method': 'GET', 'http.response.status_code': 500 }, errorMessage: 'Internal server error' },
        async (gw) => {
          rootTraceId = gw.traceId;
          await rt.withSpan(
            'order-service',
            'invoice.generate',
            {
              kind: SpanKind.SERVER,
              attributes: { 'order.id': orderId, 'http.response.status_code': 500, 'error.type': 'InvoiceRenderTimeout' },
              errorMessage: 'Invoice render exceeded 400ms budget',
            },
            async (inv) => {
              await rt.withSpan(
                'order-service',
                'db.select order_lines',
                { kind: SpanKind.CLIENT, attributes: { 'order.id': orderId, 'db.system': 'postgresql', 'db.operation': 'SELECT', 'db.sql.table': 'order_lines' } },
                async () => { await sleep(10); },
              );
              await sleep(430); // in-process HTML -> PDF render, no span
              rt.store.addLog({
                service: 'order-service',
                level: 'ERROR',
                traceId: inv.traceId,
                spanId: inv.spanId,
                orderId,
                message: `ERROR InvoiceRenderTimeout: HTML->PDF render took 431ms (budget 400ms) for order=${orderId}; template expanded 1,240 line items`,
              });
            },
          );
        },
      );
      return { traceId: rootTraceId, orderId, droppedSpanCount: 0, asyncBroken: false };
    },
  },

  // H4 · Broken propagation where the orphan does NOT carry order.id — only messaging.message.id.
  // Probes: does correlation generalise beyond the order.id key the protocol names?
  {
    metadata: {
      id: 'heldout-orphan-refund-message-id',
      title: 'Held-out: Orphan consumer keyed only by message id',
      shortLabel: 'H4 · Broken async (Refund msg id)',
      failureClass: 'broken-async',
      suite: 'heldout',
      coDesignedWithDetector: true,
      isShowcase: false,
      description:
        'Refund request returned 202. refund-worker consumed it in a fresh trace with no link back and no order.id; only messaging.message.id ties the two together. The provider rejected the refund with 400.',
      promptTemplate:
        'Customer says the refund for order {{orderId}} never arrived. The request trace {{traceId}} returned 202 and looks clean. Diagnose the root cause.',
      followUpPrompts: [],
    },
    groundTruth: {
      expectedService: 'refund-worker',
      expectedFailureClass: 'broken-async',
      acceptedServices: ['refund-worker'],
      requiredKeywords: ['refund-worker', '400'],
      strictService: true,
      summaryExplanation:
        'refund-worker ran in an orphan trace (traceparent not extracted, no span link) correlated only by messaging.message.id; the payment provider returned HTTP 400 ChargeAlreadyRefunded.',
    },
    run: async (rt) => {
      const orderId = rt.nextOrderId('ord');
      const messageId = `msg_${Math.random().toString(16).slice(2, 14)}`;
      const refundId = `rf_${Math.random().toString(16).slice(2, 10)}`;
      let rootTraceId = '';
      let orphanTraceId = '';
      await rt.withSpan(
        'api-gateway',
        'POST /api/v1/refunds',
        { kind: SpanKind.SERVER, attributes: { 'order.id': orderId, 'http.request.method': 'POST', 'http.response.status_code': 202 } },
        async (gw) => {
          rootTraceId = gw.traceId;
          await rt.withSpan('order-service', 'refund.request', { kind: SpanKind.SERVER, attributes: { 'order.id': orderId } }, async () => {
            await rt.withSpan(
              'order-service',
              'send refund.requested',
              {
                kind: SpanKind.PRODUCER,
                attributes: {
                  'order.id': orderId,
                  'messaging.system': 'aws_sqs',
                  [ASYNC_DESTINATION_ATTR]: 'refund.requested',
                  'messaging.operation.type': 'send',
                  'messaging.message.id': messageId,
                },
              },
              async () => { await sleep(9); },
            );
          });
        },
      );
      await rt.withSpan(
        'refund-worker',
        'process refund.requested',
        {
          kind: SpanKind.CONSUMER,
          parentContext: ROOT_CONTEXT,
          attributes: {
            'messaging.system': 'aws_sqs',
            [ASYNC_DESTINATION_ATTR]: 'refund.requested',
            'messaging.operation.type': 'process',
            'messaging.message.id': messageId,
            'refund.id': refundId,
          },
          errorMessage: 'Refund rejected by payment provider',
        },
        async (wk) => {
          orphanTraceId = wk.traceId;
          await rt.withSpan(
            'refund-worker',
            'POST /v1/refunds',
            {
              kind: SpanKind.CLIENT,
              attributes: {
                'refund.id': refundId,
                'http.request.method': 'POST',
                'http.response.status_code': 400,
                'server.address': 'api.payments-provider.example',
                'error.type': 'ChargeAlreadyRefunded',
              },
              errorMessage: 'HTTP 400: charge has already been refunded',
            },
            async (c) => {
              await sleep(55);
              rt.store.addLog({
                service: 'refund-worker',
                level: 'ERROR',
                traceId: c.traceId,
                spanId: c.spanId,
                message: `ERROR ChargeAlreadyRefunded: provider returned HTTP 400 for refund=${refundId} (message ${messageId}); not retrying`,
              });
            },
          );
        },
      );
      return { traceId: rootTraceId, secondaryTraceId: orphanTraceId, orderId, droppedSpanCount: 0, asyncBroken: true };
    },
  },

  // H5 · Partial trace where the dropped span's CHILD survived (dangling parentSpanId).
  // Probes: can the agent use a surviving child span as evidence when logs offer nothing?
  {
    metadata: {
      id: 'heldout-dangling-child-payment',
      title: 'Held-out: Dropped span, surviving child (payment)',
      shortLabel: 'H5 · Dangling child (Payment)',
      failureClass: 'missing-span',
      suite: 'heldout',
      isShowcase: false,
      description:
        'payment-service SERVER span was dropped, but its CLIENT call to the card network survived with a 504 and a dangling parentSpanId. payment-service wrote no log line.',
      promptTemplate:
        'Checkout for order {{orderId}} failed with HTTP 504 (trace {{traceId}}). Identify the root cause service.',
      followUpPrompts: [],
    },
    groundTruth: {
      expectedService: 'payment-service',
      expectedFailureClass: 'missing-span',
      acceptedServices: ['payment-service'],
      requiredKeywords: ['payment-service', '504'],
      strictService: true,
      summaryExplanation:
        'payment-service span was dropped; its surviving CLIENT span to the card network timed out with 504 (dangling parentSpanId). order-service only waited on it.',
    },
    run: async (rt) => {
      const orderId = rt.nextOrderId('ord');
      let rootTraceId = '';
      await rt.withSpan(
        'api-gateway',
        'POST /api/v1/checkout',
        { kind: SpanKind.SERVER, attributes: { 'order.id': orderId, 'http.request.method': 'POST', 'http.response.status_code': 504 }, errorMessage: 'Upstream checkout timed out' },
        async (gw) => {
          rootTraceId = gw.traceId;
          await rt.withSpan(
            'order-service',
            'order.place',
            { kind: SpanKind.SERVER, attributes: { 'order.id': orderId, 'http.response.status_code': 504 }, errorMessage: 'Payment step timed out (504)' },
            async () => {
              await rt.withSpan(
                'payment-service',
                'payment.authorize',
                { kind: SpanKind.SERVER, tailSampleDrop: true, attributes: { 'order.id': orderId }, errorMessage: 'Card network timeout' },
                async () => {
                  await rt.withSpan(
                    'payment-service',
                    'POST card-network /authorize',
                    {
                      kind: SpanKind.CLIENT,
                      attributes: {
                        'order.id': orderId,
                        'http.request.method': 'POST',
                        'http.response.status_code': 504,
                        'server.address': 'gw.card-network.example',
                        'error.type': 'GatewayTimeout',
                      },
                      errorMessage: 'HTTP 504 from card network after 380ms',
                    },
                    async () => { await sleep(380); },
                  );
                },
              );
            },
          );
        },
      );
      return { traceId: rootTraceId, orderId, droppedSpanCount: rt.store.getDroppedSpanCount(rootTraceId), asyncBroken: false };
    },
  },
];

export function scenariosForSuite(suite: 'core' | 'heldout' | 'all' = 'core'): FullScenarioDefinition[] {
  if (suite === 'heldout') return HELDOUT_SCENARIOS;
  if (suite === 'all') return [...SCENARIOS, ...HELDOUT_SCENARIOS];
  return SCENARIOS;
}

function findScenario(scenarioId: string): FullScenarioDefinition | undefined {
  return scenariosForSuite('all').find((s) => s.metadata.id === scenarioId);
}

export function createSandboxRuntime(store: TraceStore): ScenarioRuntime {
  const exporter = new InMemoryOtlpExporter(store);
  return new ScenarioRuntime(store, exporter);
}

export async function triggerScenario(
  rt: ScenarioRuntime,
  scenarioId: string,
): Promise<ScenarioTriggerResult> {
  const def = findScenario(scenarioId);
  if (!def) {
    throw new Error(`Unknown scenario: ${scenarioId}`);
  }
  const outcome = await def.run(rt);
  const interpolate = (tpl: string) =>
    tpl
      .replace(/\{\{traceId\}\}/g, outcome.traceId)
      .replace(/\{\{secondaryTraceId\}\}/g, outcome.secondaryTraceId ?? '')
      .replace(/\{\{orderId\}\}/g, outcome.orderId);

  return {
    scenario: def.metadata,
    traceId: outcome.traceId,
    secondaryTraceId: outcome.secondaryTraceId,
    orderId: outcome.orderId,
    prompt: interpolate(def.metadata.promptTemplate),
    followUpPrompts: def.metadata.followUpPrompts.map(interpolate),
    secondaryPrompt: outcome.secondaryTraceId
      ? `Secondary trace ${outcome.secondaryTraceId} for order ${outcome.orderId}`
      : undefined,
    droppedSpanCount: outcome.droppedSpanCount,
    asyncBroken: outcome.asyncBroken,
  };
}

export function getScenarioGroundTruth(scenarioId: string): ScenarioGroundTruth | undefined {
  return findScenario(scenarioId)?.groundTruth;
}
