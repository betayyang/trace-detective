/**
 * Premise checks for the v3 retest, no model call. Usage: tsx premise.ts <run dir> <out.json>
 * Reported as they come out; never used to re-pick (PREREGISTRATION-V3.md, amendment).
 */
import fs from 'node:fs';
import { TraceStore } from '../../../src/otel-sandbox/store.js';
import { importOtlpFiles } from '../../../src/otel-demo/import-otlp.js';

const [run, out] = process.argv.slice(2);
const store = new TraceStore();
console.log('import', JSON.stringify(importOtlpFiles(store, `${run}/traces.jsonl`, `${run}/logs.jsonl`, {} as any)));
const picks = JSON.parse(fs.readFileSync(`${run}/picks.json`, 'utf8')) as any[];
const rows = picks.map((p) => {
  const raw = store.getRawTrace(p.traceId) ?? [];
  const v2 = JSON.stringify(store.getTraceSummary(p.traceId));
  const s3 = store.getTraceSummary(p.traceId, { fanout: true, lag: true })!;
  const slowest = [...raw].filter((s) => s.kind !== 'SERVER' || s.parentSpanId).sort((a, b) => b.durationMs - a.durationMs)[0];
  const leaf = [...raw]
    .filter((s) => !raw.some((c) => c.parentSpanId === s.spanId))
    .sort((a, b) => b.durationMs - a.durationMs)[0];
  return {
    flag: p.flag,
    trace: p.traceId.slice(0, 8),
    spans: raw.length,
    totalMs: Math.round(s3.totalDurationMs),
    rawBytes: JSON.stringify(raw).length,
    v2Bytes: v2.length,
    v3Bytes: JSON.stringify(s3).length,
    errorSpans: raw.filter((s) => s.status.code === 'ERROR').map((s) => `${s.serviceName}/${s.name}`).slice(0, 4),
    slowestLeaf: leaf ? `${leaf.serviceName}/${leaf.name} ${Math.round(leaf.durationMs)}ms` : null,
    slowestNonRoot: slowest ? `${slowest.serviceName}/${slowest.name} ${Math.round(slowest.durationMs)}ms` : null,
    async: (s3.integrity.asyncConsumers ?? []).flatMap((b) =>
      b.consumers.map((c) => `${c.service} x${c.spanCount} lag ${c.lagMs?.min}/${c.lagMs?.median}/${c.lagMs?.max}`),
    ),
  };
});
for (const r of rows) console.log(JSON.stringify(r));
fs.writeFileSync(out, JSON.stringify(rows, null, 1));
