/**
 * Run the frozen agent variants on pre-registered OpenTelemetry Demo picks.
 * Usage: tsx --import ./src/agent/instrument.ts src/otel-demo/run-probe.ts <tracesPath> <logsPath> <picks.json> <out.json> [variants]
 */
import fs from 'node:fs';
import * as Sentry from '@sentry/node';
import { runDiagnosis } from '../agent/detective.js';
import { SANDBOX_BASE_URL } from '../agent/tools.js';
import type { AgentVariant } from '../shared/types.js';

const [tracesPath, logsPath, picksPath, outPath, variantsArg = 'v1,v2', repArg = '1'] = process.argv.slice(2);
/** Repeat index: the same pick and variant can be run again under rep 2, 3, ... */
const rep = Number(repArg) || 1;
const variants = variantsArg.split(',') as AgentVariant[];

/** Probe scoring only: the service the answer names, without the sandbox-specific service list. */
export function namedService(answer: string): string {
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
  console.log('imported', JSON.stringify(imp));
  const picks = JSON.parse(fs.readFileSync(picksPath, 'utf8')) as any[];
  // Resume: keep rows already written for this picks file.
  const rows: any[] = fs.existsSync(outPath) ? (JSON.parse(fs.readFileSync(outPath, 'utf8')).rows ?? []) : [];
  const done = new Set(rows.map((r) => `${r.traceId}:${r.variant}:${r.rep ?? 1}`));
  for (const p of picks) {
    for (const v of variants) {
      if (done.has(`${p.traceId}:${v}:${rep}`)) continue;
      let r: any;
      // PROBE_MAX_ATTEMPTS=1 for the planned flood run: a retry would cost another million tokens.
      const MAX_ATTEMPTS = Number(process.env.PROBE_MAX_ATTEMPTS) || 3;
      for (let attempt = 1; attempt <= MAX_ATTEMPTS && !r; attempt++) {
        try {
          r = await runDiagnosis({
            sessionId: `otel-demo-${p.flag}-${p.traceId.slice(0, 8)}-r${rep}-a${attempt}`, mode: v === 'v1' ? 'v1' : 'v2', variant: v,
            message: p.prompt, traceId: p.traceId, orderId: p.orderId ?? undefined, userId: `otel-demo-${v}`,
          });
        } catch (err) {
          console.log(JSON.stringify({ flag: p.flag, v, attempt, error: String(err).slice(0, 200) }));
          if (attempt === MAX_ATTEMPTS) {
            rows.push({ ...p, variant: v, rep, named: 'error', pass: false, error: String(err).slice(0, 300) });
            fs.writeFileSync(outPath, JSON.stringify({ imp, rows }, null, 2));
          } else if (String(err).includes('429')) {
            // Provider TPM limit: quick retries just fail again (12 runs died in 17 s on 2026-12-22). Wait out the minute.
            await new Promise((resolve) => setTimeout(resolve, 65_000));
          }
        }
      }
      if (!r) continue;
      const named = namedService(r.answer);
      const row = { ...p, variant: v, rep, named, pass: p.accepted.includes(named), inputTokens: r.usage.inputTokens,
        outputTokens: r.usage.outputTokens, llmCalls: r.llmCalls, toolCalls: r.toolCalls.length,
        empty: r.toolCalls.filter((c: any) => c.resultCount === 0).length, ms: r.durationMs, stepCap: r.maxStepsExceeded,
        guard: r.guardTripped, sentryTraceId: r.sentryTraceId,
        toolDetail: r.toolCalls.map((c: any) => ({ name: c.name, bytes: c.resultBytes, count: c.resultCount })), answer: r.answer };
      rows.push(row);
      console.log(JSON.stringify({ flag: p.flag, v, named, pass: row.pass, in: row.inputTokens, tools: row.toolCalls, empty: row.empty }));
      fs.writeFileSync(outPath, JSON.stringify({ imp, rows }, null, 2));
      // A very large run can use up the provider's per-minute token budget; let the minute pass.
      if ((row.inputTokens ?? 0) > 300_000) await new Promise((resolve) => setTimeout(resolve, 65_000));
    }
  }
}
// Flush before exit: without it the last run's spans never reach Sentry (seen on 2026-12-22 and 12-23).
main().then(() => Sentry.flush(10_000)).then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
