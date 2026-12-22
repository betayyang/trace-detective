/**
 * Probe only: load OTLP/JSON written by the OpenTelemetry Collector `file` exporter
 * (one ExportTraceServiceRequest / ExportLogsServiceRequest per line) into the TraceStore.
 *
 * The mapping is 1:1 on OTLP fields. No attribute is renamed or invented, so the frozen
 * agent sees the OpenTelemetry Demo's telemetry exactly as the demo emits it. One index:
 * a log record's `demo.order.id` attribute also fills the store's `orderId` log field.
 */
import fs from 'node:fs';
import type { AttributeValue, ServiceLog, StoredSpan } from '../shared/types.js';
import type { TraceStore } from '../otel-sandbox/store.js';

type OtlpAnyValue = {
  stringValue?: string;
  intValue?: string | number;
  doubleValue?: number;
  boolValue?: boolean;
  arrayValue?: { values?: OtlpAnyValue[] };
  kvlistValue?: unknown;
  bytesValue?: string;
};
type OtlpKV = { key: string; value?: OtlpAnyValue };

function anyValue(v: OtlpAnyValue | undefined): AttributeValue | undefined {
  if (!v) return undefined;
  if (v.stringValue !== undefined) return v.stringValue;
  if (v.intValue !== undefined) return Number(v.intValue);
  if (v.doubleValue !== undefined) return v.doubleValue;
  if (v.boolValue !== undefined) return v.boolValue;
  if (v.arrayValue) {
    const vals = (v.arrayValue.values ?? []).map(anyValue);
    if (vals.every((x) => typeof x === 'string')) return vals as string[];
    if (vals.every((x) => typeof x === 'number')) return vals as number[];
    return JSON.stringify(vals);
  }
  if (v.kvlistValue !== undefined) return JSON.stringify(v.kvlistValue);
  if (v.bytesValue !== undefined) return v.bytesValue;
  return undefined;
}

function attrs(list: OtlpKV[] | undefined): Record<string, AttributeValue> {
  const out: Record<string, AttributeValue> = {};
  for (const kv of list ?? []) {
    const val = anyValue(kv.value);
    if (val !== undefined) out[kv.key] = val;
  }
  return out;
}

const nsToMs = (ns: string | number | undefined): number => Number(BigInt(String(ns ?? '0')) / 1000n) / 1000;

const KIND: Record<number, StoredSpan['kind']> = { 1: 'INTERNAL', 2: 'SERVER', 3: 'CLIENT', 4: 'PRODUCER', 5: 'CONSUMER' };
const STATUS: Record<number, StoredSpan['status']['code']> = { 0: 'UNSET', 1: 'OK', 2: 'ERROR' };

function* jsonLines(path: string): Generator<any> {
  if (!fs.existsSync(path)) return;
  for (const line of fs.readFileSync(path, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      yield JSON.parse(line);
    } catch {
      // the collector may be mid-write on the last line of a live file: skip it
    }
  }
}

export interface ImportWindow {
  /** Only import telemetry with start time inside [fromMs, toMs] (epoch ms). */
  fromMs?: number;
  toMs?: number;
}

export function importOtlpFiles(
  store: TraceStore,
  tracesPath: string,
  logsPath: string,
  win: ImportWindow = {},
): { spans: number; logs: number; traces: number } {
  const inWin = (t: number) => (win.fromMs === undefined || t >= win.fromMs) && (win.toMs === undefined || t <= win.toMs);
  let spans = 0;
  const traceIds = new Set<string>();
  for (const req of jsonLines(tracesPath)) {
    for (const rs of req.resourceSpans ?? []) {
      const resourceAttributes = attrs(rs.resource?.attributes);
      const serviceName = String(resourceAttributes['service.name'] ?? 'unknown');
      for (const ss of rs.scopeSpans ?? []) {
        for (const s of ss.spans ?? []) {
          const startTimeMs = nsToMs(s.startTimeUnixNano);
          if (!inWin(startTimeMs)) continue;
          const endTimeMs = nsToMs(s.endTimeUnixNano);
          const span: StoredSpan = {
            traceId: s.traceId,
            spanId: s.spanId,
            parentSpanId: s.parentSpanId || undefined,
            name: s.name,
            kind: KIND[s.kind ?? 1] ?? 'INTERNAL',
            serviceName,
            startTimeMs,
            endTimeMs,
            durationMs: endTimeMs - startTimeMs,
            status: { code: STATUS[s.status?.code ?? 0] ?? 'UNSET', message: s.status?.message || undefined },
            attributes: attrs(s.attributes),
            resourceAttributes,
            events: (s.events ?? []).map((e: any) => ({ name: e.name, timestampMs: nsToMs(e.timeUnixNano), attributes: attrs(e.attributes) })),
            links: (s.links ?? []).map((l: any) => ({ traceId: l.traceId, spanId: l.spanId })),
          };
          store.addSpan(span, false);
          traceIds.add(span.traceId);
          spans++;
        }
      }
    }
  }
  let logs = 0;
  for (const req of jsonLines(logsPath)) {
    for (const rl of req.resourceLogs ?? []) {
      const resourceAttributes = attrs(rl.resource?.attributes);
      const service = String(resourceAttributes['service.name'] ?? 'unknown');
      for (const sl of rl.scopeLogs ?? []) {
        for (const r of sl.logRecords ?? []) {
          const timestampMs = nsToMs(r.timeUnixNano || r.observedTimeUnixNano);
          if (!inWin(timestampMs)) continue;
          const sev = Number(r.severityNumber ?? 0);
          const level: ServiceLog['level'] = sev >= 17 ? 'ERROR' : sev >= 13 ? 'WARN' : 'INFO';
          const body = anyValue(r.body);
          const logAttrs = attrs(r.attributes);
          // The demo's business order key on log records is `demo.order.id`; the store indexes it as orderId.
          const orderId = typeof logAttrs['demo.order.id'] === 'string' ? (logAttrs['demo.order.id'] as string) : undefined;
          store.addLog({
            timestampMs,
            service,
            level,
            message: typeof body === 'string' ? body : JSON.stringify(body ?? ''),
            traceId: r.traceId || undefined,
            spanId: r.spanId || undefined,
            orderId,
            attributes: logAttrs,
          });
          logs++;
        }
      }
    }
  }
  return { spans, logs, traces: traceIds.size };
}
