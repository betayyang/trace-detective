import { SpanKind, SpanStatusCode } from '@opentelemetry/api';
import type { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace-base';
import type {
  AsyncBoundaryConsumers,
  AsyncConsumerStats,
  AttributeValue,
  CompactSpan,
  RelatedTraceMatch,
  ServiceLog,
  SpanEvent,
  SpanStatusCodeLabel,
  StoredSpan,
  TraceCompletenessReport,
  TraceSummary,
  UnexplainedGap,
} from '../shared/types.js';

export const TAIL_SAMPLE_DROP_ATTR = '_sim.tail_sample_drop';
/**
 * OTel semconv attributes a CLIENT span may carry to name the remote service
 * (`server.service.name` is current; `peer.service` is its deprecated predecessor).
 */
export const EXPECTED_DOWNSTREAM_ATTRS = ['server.service.name', 'peer.service'] as const;
export const ASYNC_DESTINATION_ATTR = 'messaging.destination.name';
export const MESSAGE_ID_ATTR = 'messaging.message.id';

const KEY_ATTRIBUTE_ALLOWLIST = new Set([
  'order.id',
  'payment.id',
  'customer.id',
  'refund.id',
  'tenant.id',
  'http.request.method',
  'http.route',
  'http.response.status_code',
  'server.service.name',
  'peer.service',
  'rpc.method',
  'messaging.system',
  'messaging.destination.name',
  'messaging.operation',
  'messaging.operation.type',
  'messaging.message.id',
  'db.system',
  'db.operation',
  'db.sql.table',
  'cache.hit',
  'cache.fallback',
  'error.type',
  'error.message',
  'retry.attempt',
  'retry.max_attempts',
  'circuit_breaker.state',
  'validation.field',
]);

function hrTimeToMs(hr: [number, number]): number {
  return hr[0] * 1000 + hr[1] / 1e6;
}

function mapSpanKind(kind: SpanKind): StoredSpan['kind'] {
  switch (kind) {
    case SpanKind.SERVER:
      return 'SERVER';
    case SpanKind.CLIENT:
      return 'CLIENT';
    case SpanKind.PRODUCER:
      return 'PRODUCER';
    case SpanKind.CONSUMER:
      return 'CONSUMER';
    default:
      return 'INTERNAL';
  }
}

function mapStatusCode(code: SpanStatusCode): SpanStatusCodeLabel {
  switch (code) {
    case SpanStatusCode.OK:
      return 'OK';
    case SpanStatusCode.ERROR:
      return 'ERROR';
    default:
      return 'UNSET';
  }
}

function normalizeAttrs(raw: Record<string, unknown>): Record<string, AttributeValue> {
  const out: Record<string, AttributeValue> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined || v === null) continue;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      out[k] = v;
    } else if (Array.isArray(v)) {
      if (v.every((x) => typeof x === 'string')) out[k] = v as string[];
      else if (v.every((x) => typeof x === 'number')) out[k] = v as number[];
      else if (v.every((x) => typeof x === 'boolean')) out[k] = v as boolean[];
      else out[k] = JSON.stringify(v);
    } else {
      out[k] = JSON.stringify(v);
    }
  }
  return out;
}

/**
 * Generates realistic production K8s/host/process/OTel-SDK resource metadata
 * matching what real OpenTelemetry collectors emit in microservice clusters.
 */
function buildVerboseResourceAttributes(serviceName: string): Record<string, AttributeValue> {
  const podHash = serviceName
    .split('')
    .reduce((acc, ch) => (acc * 31 + ch.charCodeAt(0)) % 99999, 17)
    .toString(36)
    .padStart(5, 'a');
  return {
    'service.name': serviceName,
    'service.namespace': 'commerce-prod',
    'service.version': '2.14.3-sha.9f41c8b',
    'service.instance.id': `${serviceName}-7d8c9f5b4-${podHash}`,
    'deployment.environment.name': 'production',
    'cloud.provider': 'alibabacloud',
    'cloud.region': 'ap-southeast-1',
    'cloud.availability_zone': 'ap-southeast-1a',
    'k8s.cluster.name': 'commerce-ack-sg-01',
    'k8s.namespace.name': 'commerce-core',
    'k8s.deployment.name': `${serviceName}-deploy`,
    'k8s.deployment.uid': `f81b3e22-91ad-4d80-a710-${podHash.padEnd(12, '0')}`,
    'k8s.replicaset.name': `${serviceName}-7d8c9f5b4`,
    'k8s.pod.name': `${serviceName}-7d8c9f5b4-${podHash}`,
    'k8s.pod.uid': `c01a74f0-4c99-4a12-b831-${podHash.padEnd(12, '1')}`,
    'k8s.node.name': 'ip-10-42-18-91.ap-southeast-1.compute.internal',
    'k8s.container.name': serviceName,
    'k8s.container.restart_count': 0,
    'container.image.name': `registry.internal/commerce/${serviceName}`,
    'container.image.tag': '2.14.3',
    'host.arch': 'arm64',
    'os.type': 'linux',
    'os.version': '6.6.48-alpine',
    'process.pid': 1421,
    'process.executable.name': 'node',
    'process.runtime.name': 'nodejs',
    'process.runtime.version': process.version,
    'process.command_args': [
      '/usr/local/bin/node',
      '--enable-source-maps',
      '--max-old-space-size=1024',
      `/app/dist/${serviceName}/main.js`,
    ],
    'telemetry.sdk.language': 'nodejs',
    'telemetry.sdk.name': 'opentelemetry',
    'telemetry.sdk.version': '1.30.1',
    'telemetry.distro.name': 'commerce-otel-distro',
    'telemetry.distro.version': '0.9.4',
    'otel.scope.name': `@commerce/${serviceName}`,
    'otel.scope.version': '2.14.3',
  };
}

function buildVerboseSpanNoise(serviceName: string, spanName: string): Record<string, AttributeValue> {
  return {
    'network.protocol.name': 'http',
    'network.protocol.version': '1.1',
    'server.address': `${serviceName}.commerce-core.svc.cluster.local`,
    'server.port': 8080,
    'thread.id': 0,
    'code.namespace': `${serviceName.replace(/-/g, '_')}.handlers`,
    'code.function': spanName.replace(/[^a-zA-Z0-9_]/g, '_'),
    'mesh.sidecar.version': 'envoy/1.31.2',
    'mesh.mtls.enabled': true,
    'collector.pipeline': 'traces/tail_sampled_prod',
    'collector.receiver': 'otlp/grpc',
    'collector.batch.size': 128,
    'sampling.policy.version': 'v4.2-probabilistic-and-tail',
    'sampling.head.decision': 'RECORD_AND_SAMPLE',
  };
}

export interface AsyncAuditOptions {
  fanout?: boolean;
  lag?: boolean;
}

/** v3: group the consumer spans that link to one publish span by service (count, optional lag, 2 sample trace ids). */
function summarizeLinkedConsumers(linking: StoredSpan[], publishStartMs: number, withLag: boolean): AsyncConsumerStats[] {
  const byService = new Map<string, StoredSpan[]>();
  for (const l of linking) {
    const list = byService.get(l.serviceName) ?? [];
    list.push(l);
    byService.set(l.serviceName, list);
  }
  return Array.from(byService.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([service, spans]) => {
      const sorted = [...spans].sort((a, b) => a.startTimeMs - b.startTimeMs);
      // Lag is measured on the span that carries the link, not on the consumer trace's root.
      const lags = sorted.map((c) => Math.max(0, Math.round(c.startTimeMs - publishStartMs)));
      const sampleTraceIds = Array.from(new Set([sorted[0].traceId, sorted[sorted.length - 1].traceId]));
      return {
        service,
        spanCount: sorted.length,
        ...(withLag
          ? { lagMs: { min: lags[0], median: lags[Math.floor((lags.length - 1) / 2)], max: lags[lags.length - 1] } }
          : {}),
        sampleTraceIds,
      };
    });
}

export class TraceStore {
  private readonly traces = new Map<string, StoredSpan[]>();
  private readonly droppedCounts = new Map<string, number>();
  /** `${traceId}:${spanId}` of a linked-to span -> spans that carry a link pointing at it */
  private readonly inboundLinks = new Map<string, StoredSpan[]>();
  private readonly logs: ServiceLog[] = [];
  private logSeq = 1;

  addSpan(span: StoredSpan, dropByTailSampler: boolean): void {
    if (dropByTailSampler) {
      this.droppedCounts.set(span.traceId, (this.droppedCounts.get(span.traceId) ?? 0) + 1);
      return;
    }
    const list = this.traces.get(span.traceId) ?? [];
    list.push(span);
    list.sort((a, b) => a.startTimeMs - b.startTimeMs);
    this.traces.set(span.traceId, list);
    for (const link of span.links ?? []) {
      const key = `${link.traceId}:${link.spanId}`;
      const linking = this.inboundLinks.get(key) ?? [];
      linking.push(span);
      this.inboundLinks.set(key, linking);
    }
  }

  addLog(entry: Omit<ServiceLog, 'id' | 'timestampMs'> & { timestampMs?: number }): ServiceLog {
    const record: ServiceLog = {
      id: `log_${String(this.logSeq++).padStart(5, '0')}`,
      timestampMs: entry.timestampMs ?? Date.now(),
      service: entry.service,
      level: entry.level,
      message: entry.message,
      traceId: entry.traceId,
      spanId: entry.spanId,
      orderId: entry.orderId,
      attributes: entry.attributes,
    };
    this.logs.push(record);
    return record;
  }

  getDroppedSpanCount(traceId: string): number {
    return this.droppedCounts.get(traceId) ?? 0;
  }

  listTraceIds(): string[] {
    return Array.from(this.traces.keys()).reverse();
  }

  getRawTrace(traceId: string): StoredSpan[] | null {
    return this.traces.get(traceId) ?? null;
  }

  listTraces(): Array<{
    traceId: string;
    rootService: string;
    rootSpanName: string;
    spanCount: number;
    totalDurationMs: number;
    errorCount: number;
    startTimeMs: number;
    orderId?: string;
  }> {
    const result: Array<{
      traceId: string;
      rootService: string;
      rootSpanName: string;
      spanCount: number;
      totalDurationMs: number;
      errorCount: number;
      startTimeMs: number;
      orderId?: string;
    }> = [];
    for (const [traceId, spans] of this.traces.entries()) {
      if (spans.length === 0) continue;
      const root = spans.find((s) => !s.parentSpanId) ?? spans[0];
      const minStart = Math.min(...spans.map((s) => s.startTimeMs));
      const maxEnd = Math.max(...spans.map((s) => s.endTimeMs));
      const orderIdAttr = spans.map((s) => s.attributes['order.id']).find((v) => typeof v === 'string');
      result.push({
        traceId,
        rootService: root.serviceName,
        rootSpanName: root.name,
        spanCount: spans.length,
        totalDurationMs: Math.round(maxEnd - minStart),
        errorCount: spans.filter((s) => s.status.code === 'ERROR').length,
        startTimeMs: minStart,
        orderId: typeof orderIdAttr === 'string' ? orderIdAttr : undefined,
      });
    }
    return result.sort((a, b) => b.startTimeMs - a.startTimeMs);
  }

  /**
   * `asyncAudit` is opt-in (v3). Without it the output is exactly what v1/v2 were evaluated on.
   *   fanout — linked consumers are reported as per-service counts, not one entry per consumer span
   *   lag    — adds min/median/max ms between the publish span and its linked consumer spans
   */
  getTraceSummary(traceId: string, asyncAudit?: AsyncAuditOptions): TraceSummary | null {
    const spans = this.traces.get(traceId);
    if (!spans || spans.length === 0) return null;

    const minStart = Math.min(...spans.map((s) => s.startTimeMs));
    const maxEnd = Math.max(...spans.map((s) => s.endTimeMs));
    const root = spans.find((s) => !s.parentSpanId) ?? spans[0];
    const services = Array.from(new Set(spans.map((s) => s.serviceName)));
    const businessKeys: Record<string, string> = {};

    const compactSpans: CompactSpan[] = spans.map((s) => {
      const keyAttributes: Record<string, AttributeValue> = {};
      for (const [k, v] of Object.entries(s.attributes)) {
        if (KEY_ATTRIBUTE_ALLOWLIST.has(k)) {
          keyAttributes[k] = v;
        }
        if ((k === 'order.id' || k === 'payment.id' || k === 'customer.id' || k === 'refund.id') && typeof v === 'string') {
          businessKeys[k] = v;
        }
      }
      return {
        spanId: s.spanId,
        parentSpanId: s.parentSpanId,
        service: s.serviceName,
        name: s.name,
        kind: s.kind,
        startOffsetMs: Math.round(s.startTimeMs - minStart),
        durationMs: Math.round(s.durationMs),
        status: s.status.code,
        errorMessage: s.status.message,
        keyAttributes,
        eventNames: s.events.map((e) => e.name),
      };
    });

    const aggregate = Boolean(asyncAudit?.fanout);
    const completeness = this.inspectTraceCompleteness(traceId, aggregate ? asyncAudit : undefined);
    const largestGap = completeness?.unexplainedTimeGaps.reduce<UnexplainedGap | undefined>(
      (best, g) => (!best || g.gapDurationMs > best.gapDurationMs ? g : best),
      undefined,
    );
    const boundaries = completeness?.asyncBoundaries ?? [];
    const brokenAsyncOrderIds = Array.from(
      new Set(
        boundaries
          .filter((b) => b.consumerResolution === 'unresolved')
          .map((b) => b.orderId)
          .filter((id): id is string => Boolean(id)),
      ),
    );
    const linkedAsyncConsumers = boundaries.flatMap((b) =>
      (b.linkedConsumers ?? []).map((c) => ({
        destination: b.destination,
        consumerTraceId: c.traceId,
        consumerService: c.service,
      })),
    );

    const asyncConsumers: AsyncBoundaryConsumers[] = boundaries
      .filter((b) => (b.consumerStats?.length ?? 0) > 0)
      .map((b) => ({
        destination: b.destination,
        producerService: b.service,
        producerSpanId: b.spanId,
        consumers: b.consumerStats ?? [],
      }));

    return {
      traceId,
      rootService: root.serviceName,
      rootSpanName: root.name,
      spanCount: spans.length,
      totalDurationMs: Math.round(maxEnd - minStart),
      errorCount: spans.filter((s) => s.status.code === 'ERROR').length,
      services,
      businessKeys,
      integrity: {
        isComplete: completeness?.isComplete ?? true,
        unexplainedGapMs: largestGap?.gapDurationMs ?? 0,
        gapParentService: largestGap?.parentService,
        brokenAsyncOrderIds,
        ...(aggregate ? { asyncConsumers } : { linkedAsyncConsumers }),
        warnings: completeness?.warnings ?? [],
      },
      spans: compactSpans,
    };
  }

  getSpanDetail(traceId: string, spanId: string): StoredSpan | null {
    const spans = this.traces.get(traceId);
    if (!spans) return null;
    return spans.find((s) => s.spanId === spanId) ?? null;
  }

  /**
   * Detects real structural anomalies in a trace:
   * - danglingParentIds: span references a parentSpanId absent from the trace (dropped intermediate span)
   * - orphanSpans: spans without parentSpanId when another root exists
   * - unexplainedTimeGaps: parent span spent >= 250ms waiting with no child span covering that window
   *   (classic signature of tail-sampling drop on a failing downstream call!)
   * - asyncBoundaries: producer spans where trace context might break downstream
   */
  inspectTraceCompleteness(traceId: string, asyncAudit?: AsyncAuditOptions): TraceCompletenessReport | null {
    const spans = this.traces.get(traceId);
    if (!spans || spans.length === 0) return null;

    const minStart = Math.min(...spans.map((s) => s.startTimeMs));
    const byId = new Map(spans.map((s) => [s.spanId, s]));
    const childrenByParent = new Map<string, StoredSpan[]>();

    const danglingParentIds: TraceCompletenessReport['danglingParentIds'] = [];
    const orphanSpans: TraceCompletenessReport['orphanSpans'] = [];
    const rootSpans = spans.filter((s) => !s.parentSpanId);

    for (const s of spans) {
      if (s.parentSpanId) {
        if (!byId.has(s.parentSpanId)) {
          danglingParentIds.push({
            spanId: s.spanId,
            missingParentSpanId: s.parentSpanId,
            service: s.serviceName,
          });
        } else {
          const list = childrenByParent.get(s.parentSpanId) ?? [];
          list.push(s);
          childrenByParent.set(s.parentSpanId, list);
        }
      }
    }

    if (rootSpans.length > 1) {
      for (const r of rootSpans.slice(1)) {
        orphanSpans.push({ spanId: r.spanId, service: r.serviceName, name: r.name });
      }
    }

    const unexplainedTimeGaps: UnexplainedGap[] = [];
    const suspectedDroppedDownstream: string[] = [];
    const asyncBoundaries: TraceCompletenessReport['asyncBoundaries'] = [];
    const warnings: string[] = [];

    const hasConsumerDescendant = (spanId: string): boolean => {
      const stack = [...(childrenByParent.get(spanId) ?? [])];
      while (stack.length > 0) {
        const c = stack.pop()!;
        if (c.kind === 'CONSUMER') return true;
        stack.push(...(childrenByParent.get(c.spanId) ?? []));
      }
      return false;
    };

    for (const s of spans) {
      // Async boundary resolution is derived from span structure only (no fault label is read):
      //   in-trace   — a CONSUMER span descends from this PRODUCER (traceparent propagated + extracted)
      //   linked     — a CONSUMER in another trace carries a span link back to this PRODUCER
      //                (the OTel messaging-semconv way to connect a new trace to its creation context)
      //   unresolved — neither: the consumer either never ran or started a fresh trace with no link back
      if (s.kind === 'PRODUCER') {
        const dest = s.attributes[ASYNC_DESTINATION_ATTR];
        const destination = typeof dest === 'string' ? dest : s.name;
        const orderId = typeof s.attributes['order.id'] === 'string' ? s.attributes['order.id'] : undefined;
        const messageId = typeof s.attributes[MESSAGE_ID_ATTR] === 'string' ? s.attributes[MESSAGE_ID_ATTR] : undefined;
        const linkingSpans = (this.inboundLinks.get(`${s.traceId}:${s.spanId}`) ?? []).filter(
          (l) => l.traceId !== s.traceId,
        );
        const linkedConsumers = linkingSpans.map((l) => ({ traceId: l.traceId, spanId: l.spanId, service: l.serviceName }));
        const consumerStats = asyncAudit?.fanout
          ? summarizeLinkedConsumers(linkingSpans, s.startTimeMs, Boolean(asyncAudit.lag))
          : undefined;
        const consumerResolution: TraceCompletenessReport['asyncBoundaries'][number]['consumerResolution'] =
          hasConsumerDescendant(s.spanId) ? 'in-trace' : linkedConsumers.length > 0 ? 'linked' : 'unresolved';
        asyncBoundaries.push({
          spanId: s.spanId,
          service: s.serviceName,
          destination,
          orderId,
          messageId,
          consumerResolution,
          ...(consumerStats
            ? consumerStats.length > 0
              ? { consumerStats }
              : {}
            : linkedConsumers.length > 0
              ? { linkedConsumers }
              : {}),
        });
        if (consumerResolution === 'unresolved') {
          const keys = [
            orderId ? `order.id="${orderId}"` : undefined,
            messageId ? `${MESSAGE_ID_ATTR}="${messageId}"` : undefined,
          ].filter(Boolean);
          warnings.push(
            `Async boundary "${destination}" in ${s.serviceName}: PRODUCER span has no CONSUMER span in this trace and no span link points back to it — the consumer likely started a separate trace without extracting traceparent. Search related traces by a correlation key on the producer (${keys.length > 0 ? keys.join(', ') : 'none recorded'}).`,
          );
        } else if (consumerResolution === 'linked' && consumerStats) {
          warnings.push(
            `Async boundary "${destination}" in ${s.serviceName}: consumers run in separate traces reached via span links — ${consumerStats
              .map(
                (c) =>
                  `${c.service} x${c.spanCount}` +
                  (c.lagMs ? ` (lag after publish min/median/max ${c.lagMs.min}/${c.lagMs.median}/${c.lagMs.max} ms)` : ''),
              )
              .join(', ')}.`,
          );
        } else if (consumerResolution === 'linked') {
          warnings.push(
            `Async boundary "${destination}" in ${s.serviceName}: consumer runs in a separate trace reached via span link (${linkedConsumers.map((c) => `${c.service} trace ${c.traceId}`).join(', ')}).`,
          );
        }
      }

      // Compute uncovered intervals inside this span (only when the uncovered window is >= 250ms)
      const children = (childrenByParent.get(s.spanId) ?? [])
        .map((c) => [c.startTimeMs, c.endTimeMs] as [number, number])
        .sort((a, b) => a[0] - b[0]);

      const expectedPeer = EXPECTED_DOWNSTREAM_ATTRS.map((k) => s.attributes[k]).find(
        (v): v is string => typeof v === 'string',
      );

      // Merge child intervals
      const merged: Array<[number, number]> = [];
      for (const [start, end] of children) {
        if (merged.length === 0 || start > merged[merged.length - 1][1]) {
          merged.push([start, end]);
        } else {
          merged[merged.length - 1][1] = Math.max(merged[merged.length - 1][1], end);
        }
      }

      const coveredMs = merged.reduce((sum, [st, en]) => sum + Math.max(0, en - st), 0);

      // Find largest gap within parent span
      let cursor = s.startTimeMs;
      let largestGap: { start: number; end: number; dur: number } | null = null;
      for (const [st, en] of merged) {
        if (st - cursor > (largestGap?.dur ?? 0)) {
          largestGap = { start: cursor, end: st, dur: st - cursor };
        }
        cursor = Math.max(cursor, en);
      }
      if (s.endTimeMs - cursor > (largestGap?.dur ?? 0)) {
        largestGap = { start: cursor, end: s.endTimeMs, dur: s.endTimeMs - cursor };
      }

      const gapThresholdMs = expectedPeer ? 180 : 250;
      if (largestGap && largestGap.dur >= gapThresholdMs && (expectedPeer || s.kind === 'CLIENT' || s.kind === 'SERVER')) {
        // Avoid flagging root api-gateway solely because its child already reported the same gap
        const childAlreadyCoversWait =
          children.length > 0 && largestGap.dur < s.durationMs * 0.6 && !expectedPeer;
        const isRootWrapperWithChildServer =
          !s.parentSpanId &&
          s.serviceName === 'api-gateway' &&
          (childrenByParent.get(s.spanId) ?? []).some((c) => c.durationMs >= s.durationMs * 0.8);
        if (!childAlreadyCoversWait && !isRootWrapperWithChildServer) {
          unexplainedTimeGaps.push({
            parentSpanId: s.spanId,
            parentService: s.serviceName,
            parentSpanName: s.name,
            gapStartOffsetMs: Math.round(largestGap.start - minStart),
            gapEndOffsetMs: Math.round(largestGap.end - minStart),
            gapDurationMs: Math.round(largestGap.dur),
            parentDurationMs: Math.round(s.durationMs),
            coveredByChildrenMs: Math.round(coveredMs),
            expectedDownstreamHint: expectedPeer,
            reason: expectedPeer
              ? `Expected downstream call to "${expectedPeer}" left a ${Math.round(largestGap.dur)}ms gap with no child span recorded — strong indicator of tail-sampling drop or missing instrumentation.`
              : `Span waited ${Math.round(largestGap.dur)}ms with no child span covering that window — a downstream span may have been dropped.`,
          });
          if (expectedPeer) {
            suspectedDroppedDownstream.push(expectedPeer);
          }
        }
      }
    }

    if (danglingParentIds.length > 0) {
      warnings.push(
        `Detected ${danglingParentIds.length} dangling parentSpanId reference(s) — an intermediate span is missing from this trace.`,
      );
    }
    if (suspectedDroppedDownstream.length > 0) {
      const unique = Array.from(new Set(suspectedDroppedDownstream));
      warnings.push(
        `Missing downstream span(s) suspected for: ${unique.join(', ')}. Query service logs by order.id and service name before blaming the caller!`,
      );
    }

    const isComplete =
      danglingParentIds.length === 0 &&
      orphanSpans.length === 0 &&
      unexplainedTimeGaps.length === 0 &&
      !asyncBoundaries.some((b) => b.consumerResolution === 'unresolved');

    return {
      traceId,
      isComplete,
      spanCount: spans.length,
      danglingParentIds,
      orphanSpans,
      unexplainedTimeGaps,
      suspectedDroppedDownstream: Array.from(new Set(suspectedDroppedDownstream)),
      asyncBoundaries,
      warnings,
    };
  }

  findRelatedTracesByAttribute(attrKey: string, attrValue: string): RelatedTraceMatch[] {
    const matches: RelatedTraceMatch[] = [];
    for (const [traceId, spans] of this.traces.entries()) {
      const hit = spans.some((s) => String(s.attributes[attrKey] ?? '') === attrValue);
      if (!hit) continue;
      const root = spans.find((s) => !s.parentSpanId) ?? spans[0];
      const minStart = Math.min(...spans.map((s) => s.startTimeMs));
      const maxEnd = Math.max(...spans.map((s) => s.endTimeMs));
      const errorSpans = spans.filter((s) => s.status.code === 'ERROR');
      const isAsyncOrphan = root.kind === 'CONSUMER';
      matches.push({
        traceId,
        rootService: root.serviceName,
        rootSpanName: root.name,
        spanCount: spans.length,
        totalDurationMs: Math.round(maxEnd - minStart),
        errorCount: errorSpans.length,
        matchedKey: attrKey,
        matchedValue: attrValue,
        hasErrors: errorSpans.length > 0,
        errorServices: Array.from(new Set(errorSpans.map((s) => s.serviceName))),
        isAsyncOrphan,
      });
    }
    return matches;
  }

  queryLogs(params: {
    service?: string;
    traceId?: string;
    orderId?: string;
    level?: string;
    limit?: number;
  }): ServiceLog[] {
    let out = this.logs;
    if (params.service) {
      out = out.filter((l) => l.service === params.service);
    }
    if (params.traceId) {
      out = out.filter((l) => l.traceId === params.traceId);
    }
    if (params.orderId) {
      out = out.filter((l) => l.orderId === params.orderId);
    }
    if (params.level) {
      const targetLevel = params.level.toUpperCase();
      out = out.filter((l) => l.level === targetLevel);
    }
    const limit = Math.min(params.limit ?? 50, 200);
    return out.slice(-limit);
  }

  clear(): void {
    this.traces.clear();
    this.droppedCounts.clear();
    this.inboundLinks.clear();
    this.logs.length = 0;
  }
}

export class InMemoryOtlpExporter implements SpanExporter {
  constructor(private readonly store: TraceStore) {}

  export(spans: ReadableSpan[], resultCallback: (result: { code: number }) => void): void {
    for (const span of spans) {
      const ctx = span.spanContext();
      const rawAttrs = span.attributes as Record<string, unknown>;
      const dropByTailSampler = rawAttrs[TAIL_SAMPLE_DROP_ATTR] === true;
      const serviceName =
        (typeof span.resource.attributes['service.name'] === 'string' &&
          span.resource.attributes['service.name'] !== 'unknown_service'
          ? span.resource.attributes['service.name']
          : undefined) ||
        (typeof rawAttrs['service.name'] === 'string' ? rawAttrs['service.name'] : undefined) ||
        span.instrumentationLibrary?.name ||
        'unknown-service';

      const cleanAttrs = { ...rawAttrs };
      delete cleanAttrs[TAIL_SAMPLE_DROP_ATTR];

      const startTimeMs = hrTimeToMs(span.startTime);
      const endTimeMs = hrTimeToMs(span.endTime);

      const events: SpanEvent[] = span.events.map((ev) => ({
        name: ev.name,
        timestampMs: hrTimeToMs(ev.time),
        attributes: normalizeAttrs((ev.attributes ?? {}) as Record<string, unknown>),
      }));

      const stored: StoredSpan = {
        traceId: ctx.traceId,
        spanId: ctx.spanId,
        parentSpanId: span.parentSpanId || undefined,
        name: span.name,
        kind: mapSpanKind(span.kind),
        serviceName,
        startTimeMs,
        endTimeMs,
        durationMs: Math.max(0, endTimeMs - startTimeMs),
        status: {
          code: mapStatusCode(span.status.code),
          message: span.status.message || undefined,
        },
        attributes: {
          ...buildVerboseSpanNoise(serviceName, span.name),
          ...normalizeAttrs(cleanAttrs),
        },
        resourceAttributes: buildVerboseResourceAttributes(serviceName),
        events,
        ...(span.links.length > 0
          ? { links: span.links.map((l) => ({ traceId: l.context.traceId, spanId: l.context.spanId })) }
          : {}),
      };

      this.store.addSpan(stored, dropByTailSampler);
    }
    resultCallback({ code: 0 });
  }

  shutdown(): Promise<void> {
    return Promise.resolve();
  }

  forceFlush(): Promise<void> {
    return Promise.resolve();
  }
}
