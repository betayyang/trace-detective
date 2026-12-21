import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as Sentry from '@sentry/node';
import { SENTRY_ENABLED } from '../agent/instrument.js';
import { DEFAULT_BASE_URL, DEFAULT_MODEL, resetSession, runDiagnosis } from '../agent/detective.js';
import { SANDBOX_BASE_URL } from '../agent/tools.js';
import type {
  AgentMode,
  DiagnoseResponse,
  EvalCaseResult,
  EvalReport,
  EvalTurnResult,
  ScenarioGroundTruth,
  ScenarioMetadata,
  ScenarioTriggerResult,
  WaterfallPayload,
} from '../shared/types.js';

const DOCS_DIR = path.resolve(process.cwd(), 'docs');

export function scoreTurn(
  turnIndex: number,
  response: DiagnoseResponse,
  gt: ScenarioGroundTruth,
): { passed: boolean; notes: string[] } {
  const lower = response.answer.toLowerCase();
  const notes: string[] = [];
  const check = gt.turnChecks?.find((c) => c.turnIndex === turnIndex);

  const acceptedServices = check?.acceptedServices ?? gt.acceptedServices;
  const requiredKeywords = check?.requiredKeywords ?? gt.requiredKeywords;
  const forbiddenKeywords = check?.forbiddenKeywords ?? [];

  const exactSvc = acceptedServices.some((s) => response.suspectedService.toLowerCase() === s.toLowerCase());
  const svcMatched = gt.strictService
    ? exactSvc
    : exactSvc ||
      (!check && acceptedServices.some((s) => s === 'none' || s === 'client') &&
        acceptedServices.some((s) => response.suspectedService.toLowerCase().includes(s.toLowerCase()))) ||
      acceptedServices.some((s) => lower.includes(s.toLowerCase()));

  if (!svcMatched) {
    notes.push(`Expected service matching [${acceptedServices.join(', ')}], got "${response.suspectedService}"`);
  }

  const missingKw = requiredKeywords.filter((k) => !lower.includes(k.toLowerCase()));
  const strictClass = ['broken-async', 'missing-span', 'async-linked', 'local-work'].includes(gt.expectedFailureClass);
  const kwOk = strictClass ? missingKw.length === 0 : (svcMatched || missingKw.length === 0);
  if (missingKw.length > 0 && !kwOk) {
    notes.push(`Missing diagnostic keywords: ${missingKw.join(', ')}`);
  }

  const hitForbidden = forbiddenKeywords.filter((k) => lower.includes(k.toLowerCase()));
  if (hitForbidden.length > 0) {
    notes.push(`Cross-trace contamination detected (mentioned: ${hitForbidden.join(', ')})`);
  }

  const wrongBlame = (gt.wrongBlameKeywords ?? []).filter((k) => lower.includes(k.toLowerCase()));
  if (wrongBlame.length > 0 && !check) {
    notes.push(`Wrongly blamed innocent service (${wrongBlame.join(', ')})`);
  }

  const passed = svcMatched && kwOk && hitForbidden.length === 0 && (check ? true : wrongBlame.length === 0);
  if (passed) notes.push('PASS');
  return { passed, notes };
}

function p95(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1);
  return Math.round(sorted[idx]);
}

function avg(values: number[]): number {
  if (values.length === 0) return 0;
  return Math.round(values.reduce((a, b) => a + b, 0) / values.length);
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} on ${url}: ${await res.text()}`);
  }
  return (await res.json()) as T;
}

async function runModeForScenario(
  mode: AgentMode,
  trigger: ScenarioTriggerResult,
  gt: ScenarioGroundTruth,
  sessionPrefix: string,
): Promise<EvalCaseResult['v1']> {
  const sessionId = `${sessionPrefix}-${trigger.scenario.id}-${mode}`;
  resetSession(sessionId, mode);

  const prompts =
    trigger.scenario.failureClass === 'multi-turn' && trigger.followUpPrompts.length > 0
      ? [trigger.prompt, ...trigger.followUpPrompts]
      : [trigger.prompt];

  const turns: EvalTurnResult[] = [];
  for (let i = 0; i < prompts.length; i++) {
    const prompt = prompts[i];
    const targetTraceId = i === 1 && trigger.secondaryTraceId ? trigger.secondaryTraceId : trigger.traceId;
    const response = await runDiagnosis({
      sessionId,
      mode,
      message: prompt,
      traceId: targetTraceId,
      orderId: i === 0 ? trigger.orderId : undefined,
      userId: `eval-${mode}`,
    });
    const scored = scoreTurn(i, response, gt);
    turns.push({
      turnIndex: i,
      prompt,
      response,
      passed: scored.passed,
      notes: scored.notes,
    });
  }

  const allPassed = turns.every((t) => t.passed);
  const accuracyScore = Number((turns.filter((t) => t.passed).length / Math.max(1, turns.length)).toFixed(2));
  const totalInputTokens = turns.reduce((s, t) => s + t.response.usage.inputTokens, 0);
  const totalOutputTokens = turns.reduce((s, t) => s + t.response.usage.outputTokens, 0);
  const totalCostUsd = Number(turns.reduce((s, t) => s + t.response.usage.estimatedCostUsd, 0).toFixed(6));
  const totalDurationMs = turns.reduce((s, t) => s + t.response.durationMs, 0);
  const totalToolCalls = turns.reduce((s, t) => s + t.response.toolCalls.length, 0);
  const totalToolPayloadBytes = turns.reduce(
    (s, t) => s + t.response.toolCalls.reduce((a, tc) => a + tc.resultBytes, 0),
    0,
  );

  return {
    passed: allPassed,
    accuracyScore,
    totalInputTokens,
    totalOutputTokens,
    totalTokens: totalInputTokens + totalOutputTokens,
    totalCostUsd,
    totalDurationMs,
    totalToolCalls,
    totalToolPayloadBytes,
    turns,
  };
}

function buildMarkdownSummary(report: EvalReport): string {
  const s1 = report.summary.v1;
  const s2 = report.summary.v2;
  const lines: string[] = [
    '# TraceDetective Evaluation Summary',
    '',
    `- **Generated**: ${report.generatedAt}`,
    `- **Model**: \`${report.model}\``,
    `- **Cases**: ${report.totalCases}`,
    '',
    '## Aggregate Comparison (v1 Before vs v2 After)',
    '',
    '| Metric | v1 (Before) | v2 (After) | Delta |',
    '| :--- | ---: | ---: | ---: |',
    `| Root-cause accuracy | ${s1.passed}/${report.totalCases} (${s1.accuracyPct}%) | ${s2.passed}/${report.totalCases} (${s2.accuracyPct}%) | +${(s2.accuracyPct - s1.accuracyPct).toFixed(1)} pp |`,
    `| Avg input tokens / case | ${s1.avgInputTokens} | ${s2.avgInputTokens} | ${Math.round(((s2.avgInputTokens - s1.avgInputTokens) / Math.max(1, s1.avgInputTokens)) * 100)}% |`,
    `| Avg output tokens / case | ${s1.avgOutputTokens} | ${s2.avgOutputTokens} | ${Math.round(((s2.avgOutputTokens - s1.avgOutputTokens) / Math.max(1, s1.avgOutputTokens)) * 100)}% |`,
    `| Avg tool payload bytes | ${s1.avgToolPayloadBytes} B | ${s2.avgToolPayloadBytes} B | ${Math.round(((s2.avgToolPayloadBytes - s1.avgToolPayloadBytes) / Math.max(1, s1.avgToolPayloadBytes)) * 100)}% |`,
    `| Avg latency | ${s1.avgDurationMs} ms | ${s2.avgDurationMs} ms | ${s2.avgDurationMs - s1.avgDurationMs} ms |`,
    `| P95 latency | ${s1.p95DurationMs} ms | ${s2.p95DurationMs} ms | ${s2.p95DurationMs - s1.p95DurationMs} ms |`,
    `| Total est. cost (USD) | $${s1.totalCostUsd.toFixed(4)} | $${s2.totalCostUsd.toFixed(4)} | $${(s2.totalCostUsd - s1.totalCostUsd).toFixed(4)} |`,
    '',
    '## Per-Scenario Results',
    '',
    '| Scenario | Class | Expected | v1 | v1 In Tok | v2 | v2 In Tok |',
    '| :--- | :--- | :--- | :---: | ---: | :---: | ---: |',
  ];

  for (const c of report.cases) {
    lines.push(
      `| ${c.scenarioId} | ${c.failureClass} | \`${c.expectedService}\` | ${c.v1.passed ? 'PASS' : 'FAIL'} | ${c.v1.totalInputTokens} | ${c.v2.passed ? 'PASS' : 'FAIL'} | ${c.v2.totalInputTokens} |`,
    );
  }
  lines.push('');
  return lines.join('\n');
}

async function main(): Promise<void> {
  if (!process.env.DASHSCOPE_API_KEY?.trim()) {
    console.error('❌ DASHSCOPE_API_KEY is required to run eval. Fill .env first.');
    process.exit(1);
  }

  try {
    await fetchJson(`${SANDBOX_BASE_URL}/health`);
  } catch {
    console.error(`❌ otel-sandbox is not running on ${SANDBOX_BASE_URL}. Start it with: npm run dev:sandbox`);
    process.exit(1);
  }

  const { scenarios } = await fetchJson<{ scenarios: ScenarioMetadata[] }>(`${SANDBOX_BASE_URL}/scenarios`);
  const model = process.env.MODEL_NAME || DEFAULT_MODEL;
  const sessionPrefix = `eval_${Date.now().toString(36)}`;
  const cases: EvalCaseResult[] = [];
  const replayCases: Array<EvalCaseResult & { waterfall?: WaterfallPayload }> = [];

  console.log(`Running ${scenarios.length} scenarios on v1 and v2 (model=${model}, sentry=${SENTRY_ENABLED})...\n`);

  for (const sc of scenarios) {
    process.stdout.write(`• ${sc.id} ... `);
    const trigger = await fetchJson<ScenarioTriggerResult>(
      `${SANDBOX_BASE_URL}/scenarios/${encodeURIComponent(sc.id)}/trigger`,
      { method: 'POST' },
    );
    const gt = await fetchJson<ScenarioGroundTruth>(
      `${SANDBOX_BASE_URL}/api/eval/ground-truth/${encodeURIComponent(sc.id)}`,
    );

    const v1 = await runModeForScenario('v1', trigger, gt, sessionPrefix);
    const v2 = await runModeForScenario('v2', trigger, gt, sessionPrefix);

    const caseResult: EvalCaseResult = {
      scenarioId: sc.id,
      title: sc.title,
      failureClass: sc.failureClass,
      expectedService: gt.expectedService,
      groundTruthSummary: gt.summaryExplanation,
      traceId: trigger.traceId,
      secondaryTraceId: trigger.secondaryTraceId,
      orderId: trigger.orderId,
      v1,
      v2,
    };
    cases.push(caseResult);

    // Fetch waterfall snapshot for static replay
    const agentPort = Number(process.env.AGENT_PORT || 4200);
    let waterfall: WaterfallPayload | undefined;
    try {
      const qs = new URLSearchParams();
      if (trigger.secondaryTraceId) qs.set('secondaryTraceId', trigger.secondaryTraceId);
      qs.set('orderId', trigger.orderId);
      waterfall = await fetchJson<WaterfallPayload>(
        `http://localhost:${agentPort}/api/traces/${encodeURIComponent(trigger.traceId)}/waterfall?${qs.toString()}`,
      );
    } catch {
      // ok if agent-server isn't running during eval
    }
    replayCases.push({ ...caseResult, waterfall });

    console.log(
      `v1=${v1.passed ? 'PASS' : 'FAIL'} (${v1.totalInputTokens} tok) | v2=${v2.passed ? 'PASS' : 'FAIL'} (${v2.totalInputTokens} tok)`,
    );
  }

  const total = cases.length;
  const v1Passed = cases.filter((c) => c.v1.passed).length;
  const v2Passed = cases.filter((c) => c.v2.passed).length;

  const report: EvalReport = {
    generatedAt: new Date().toISOString(),
    model,
    baseUrl: process.env.DASHSCOPE_BASE_URL || DEFAULT_BASE_URL,
    totalCases: total,
    summary: {
      v1: {
        passed: v1Passed,
        accuracyPct: Number(((v1Passed / Math.max(1, total)) * 100).toFixed(1)),
        avgInputTokens: avg(cases.map((c) => c.v1.totalInputTokens)),
        avgOutputTokens: avg(cases.map((c) => c.v1.totalOutputTokens)),
        avgTotalTokens: avg(cases.map((c) => c.v1.totalTokens)),
        totalCostUsd: Number(cases.reduce((s, c) => s + c.v1.totalCostUsd, 0).toFixed(6)),
        avgDurationMs: avg(cases.map((c) => c.v1.totalDurationMs)),
        p95DurationMs: p95(cases.map((c) => c.v1.totalDurationMs)),
        avgToolPayloadBytes: avg(cases.map((c) => c.v1.totalToolPayloadBytes)),
      },
      v2: {
        passed: v2Passed,
        accuracyPct: Number(((v2Passed / Math.max(1, total)) * 100).toFixed(1)),
        avgInputTokens: avg(cases.map((c) => c.v2.totalInputTokens)),
        avgOutputTokens: avg(cases.map((c) => c.v2.totalOutputTokens)),
        avgTotalTokens: avg(cases.map((c) => c.v2.totalTokens)),
        totalCostUsd: Number(cases.reduce((s, c) => s + c.v2.totalCostUsd, 0).toFixed(6)),
        avgDurationMs: avg(cases.map((c) => c.v2.totalDurationMs)),
        p95DurationMs: p95(cases.map((c) => c.v2.totalDurationMs)),
        avgToolPayloadBytes: avg(cases.map((c) => c.v2.totalToolPayloadBytes)),
      },
    },
    cases,
  };

  await fs.mkdir(DOCS_DIR, { recursive: true });
  await fs.writeFile(path.join(DOCS_DIR, 'eval-results.json'), JSON.stringify(report, null, 2), 'utf8');
  await fs.writeFile(path.join(DOCS_DIR, 'eval-summary.md'), buildMarkdownSummary(report), 'utf8');
  await fs.writeFile(
    // Single-run replay source; the published replay-data.json is built by `npm run replay:matrix`.
    path.join(DOCS_DIR, 'replay-single-run.json'),
    JSON.stringify({ ...report, cases: replayCases }, null, 2),
    'utf8',
  );

  console.log('\nSaved docs/eval-results.json, docs/eval-summary.md, and docs/replay-single-run.json');
  console.log(`Summary: v1 ${v1Passed}/${total} (${report.summary.v1.accuracyPct}%) vs v2 ${v2Passed}/${total} (${report.summary.v2.accuracyPct}%)`);

  if (SENTRY_ENABLED) {
    console.log('Flushing Sentry traces...');
    await Sentry.flush(10000);
    console.log('Sentry flush complete.');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error('❌ eval failed:', err);
    process.exit(1);
  });
}
