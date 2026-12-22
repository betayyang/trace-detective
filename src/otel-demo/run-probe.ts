/**
 * Probe: run the frozen agent variants on OpenTelemetry Demo failures (flagd fault flags).
 * Usage: tsx --import ./src/agent/instrument.ts src/otel-demo/run-probe.ts <flag> <expectedService> <tracesPath> <logsPath> <onMs> [variants] [n]
 */
import { runDiagnosis } from '../agent/detective.js';
import { SANDBOX_BASE_URL } from '../agent/tools.js';
import type { AgentVariant } from '../shared/types.js';

const [flag, expected, tracesPath, logsPath, onMsStr, variantsArg = 'v2', nArg = '3'] = process.argv.slice(2);
const onMs = Number(onMsStr);
const variants = variantsArg.split(',') as AgentVariant[];
const n = Number(nArg);

/** Probe scoring only: read the service the answer names, without the sandbox-specific service list. */
function namedService(answer: string): string {
  const text = answer.replace(/\*\*|__|`/g, '');
  const m =
    text.match(/suspected root cause service[:\s—–-]+(?:is\s+)?(?:the\s+)?([a-z0-9-]+)/i) ??
    text.match(/root cause service[:\s—–-]+(?:is\s+)?(?:the\s+)?([a-z0-9-]+)/i);
  return m?.[1]?.toLowerCase() ?? 'unparsed';
}

async function main() {
  await fetch(`${SANDBOX_BASE_URL}/api/reset`, { method: 'POST' });
  const imp = await (await fetch(`${SANDBOX_BASE_URL}/api/import-otlp`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tracesPath, logsPath }),
  })).json();
  console.log('imported', imp);
  const traces = (await (await fetch(`${SANDBOX_BASE_URL}/api/traces`)).json()) as any;
  const list: any[] = Array.isArray(traces) ? traces : traces.traces;
  // Failing user-facing checkouts after the flag went on: root at the edge, at least one error span.
  const failing = list.filter((t) => t.startTimeMs > onMs && t.errorCount > 0 && /checkout|PlaceOrder/i.test(t.rootSpanName + ' ' + JSON.stringify(t)));
  console.log('failing candidate traces', failing.length);
  const picked = failing.slice(0, n);
  const rows: any[] = [];
  for (const t of picked) {
    for (const v of variants) {
      const prompt = `A customer's checkout failed on the storefront (trace ${t.traceId}). Find the root cause service and explain what happened.`;
      const r = await runDiagnosis({ sessionId: `otel-demo-${flag}-${t.traceId.slice(0, 8)}`, mode: v === 'v1' ? 'v1' : 'v2', variant: v, message: prompt, traceId: t.traceId, userId: `probe-${v}` });
      const row = { flag, trace: t.traceId, root: `${t.rootService} ${t.rootSpanName}`, variant: v, named: namedService(r.answer), strict: namedService(r.answer) === expected, lenient: [expected, `${expected}-service`].includes(namedService(r.answer)),
        inputTokens: r.usage.inputTokens, toolCalls: r.toolCalls.length, empty: r.toolCalls.filter((c: any) => c.resultCount === 0).length,
        ms: r.durationMs, stepCap: r.maxStepsExceeded, sentryTraceId: r.sentryTraceId, answer: r.answer?.slice(0, 600) };
      rows.push(row);
      console.log(JSON.stringify(row));
    }
  }
  const fs = await import('node:fs');
  fs.writeFileSync(`/Users/yangyang/otel-demo-probe/probe-${flag}-${Date.now()}.json`, JSON.stringify({ imp, rows }, null, 2));
}
main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
