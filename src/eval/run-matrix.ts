/**
 * Ablation + held-out evaluation matrix.
 *
 *   npm run eval:matrix -- --suite all --repeats 3 --variants v1,v2,v2-no-integrity
 *
 * - Every repeat starts from an empty sandbox (POST /api/reset), so logs/traces from an
 *   earlier repeat can never answer a later one.
 * - Each scenario is triggered once per repeat; every variant then diagnoses the SAME traces.
 * - Results go to docs/eval-matrix/<timestamp>/ — the original docs/eval-results.json is untouched.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import * as Sentry from '@sentry/node';
import { SENTRY_ENABLED } from '../agent/instrument.js';
import { DEFAULT_BASE_URL, DEFAULT_MODEL, resetSession, runDiagnosis } from '../agent/detective.js';
import { SANDBOX_BASE_URL } from '../agent/tools.js';
import { ALL_VARIANTS, MATRIX_VARIANTS, isAgentVariant } from '../agent/variants.js';
import type {
  AgentVariant,
  DiagnoseResponse,
  ScenarioGroundTruth,
  ScenarioMetadata,
  ScenarioTriggerResult,
} from '../shared/types.js';
import { scoreTurn } from './run-eval.js';

export interface TurnRow {
  turnIndex: number;
  prompt: string;
  /** lenient = the original scoring (an accepted service named anywhere in the answer counts) */
  passed: boolean;
  /** strict = the parsed "Suspected root cause service" must equal an accepted service */
  passedStrict: boolean;
  notes: string[];
  response: DiagnoseResponse;
}

export interface RunRow {
  repeat: number;
  scenarioId: string;
  suite: 'core' | 'heldout';
  coDesigned: boolean;
  failureClass: string;
  expectedService: string;
  variant: AgentVariant;
  passed: boolean;
  passedStrict: boolean;
  inputTokens: number;
  outputTokens: number;
  toolCalls: number;
  emptyToolResults: number;
  llmCalls: number;
  durationMs: number;
  maxStepsExceeded: boolean;
  guardTripped: boolean;
  suspected: string[];
  sentryTraceIds: string[];
  error?: string;
  turns: TurnRow[];
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  if (!res.ok) throw new Error(`HTTP ${res.status} on ${url}: ${await res.text()}`);
  return (await res.json()) as T;
}

function quantile(values: number[], q: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * q) - 1));
  return Math.round(sorted[idx]);
}

const mean = (xs: number[]) => (xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : 0);

async function runVariant(
  variant: AgentVariant,
  repeat: number,
  sessionPrefix: string,
  trigger: ScenarioTriggerResult,
  gt: ScenarioGroundTruth,
): Promise<RunRow> {
  const sessionId = `${sessionPrefix}-r${repeat}-${trigger.scenario.id}-${variant}`;
  resetSession(sessionId, variant);
  const prompts =
    trigger.scenario.failureClass === 'multi-turn' && trigger.followUpPrompts.length > 0
      ? [trigger.prompt, ...trigger.followUpPrompts]
      : [trigger.prompt];

  const row: RunRow = {
    repeat,
    scenarioId: trigger.scenario.id,
    suite: trigger.scenario.suite ?? 'core',
    coDesigned: trigger.scenario.coDesignedWithDetector === true,
    failureClass: trigger.scenario.failureClass,
    expectedService: gt.expectedService,
    variant,
    passed: false,
    passedStrict: false,
    inputTokens: 0,
    outputTokens: 0,
    toolCalls: 0,
    emptyToolResults: 0,
    llmCalls: 0,
    durationMs: 0,
    maxStepsExceeded: false,
    guardTripped: false,
    suspected: [],
    sentryTraceIds: [],
    turns: [],
  };

  try {
    for (let i = 0; i < prompts.length; i++) {
      const targetTraceId = i === 1 && trigger.secondaryTraceId ? trigger.secondaryTraceId : trigger.traceId;
      const response = await runDiagnosis({
        sessionId,
        mode: variant === 'v1' ? 'v1' : 'v2',
        variant,
        message: prompts[i],
        traceId: targetTraceId,
        orderId: i === 0 ? trigger.orderId : undefined,
        userId: `eval-${variant}`,
      });
      const scored = scoreTurn(i, response, gt);
      const strict = gt.strictService ? scored : scoreTurn(i, response, { ...gt, strictService: true });
      row.turns.push({
        turnIndex: i,
        prompt: prompts[i],
        passed: scored.passed,
        passedStrict: strict.passed,
        notes: strict.passed === scored.passed ? scored.notes : [...scored.notes, ...strict.notes.map((n) => `[strict] ${n}`)],
        response,
      });
      row.inputTokens += response.usage.inputTokens;
      row.outputTokens += response.usage.outputTokens;
      row.toolCalls += response.toolCalls.length;
      row.emptyToolResults += response.toolCalls.filter((tc) => tc.resultCount === 0).length;
      row.llmCalls += response.llmCalls;
      row.durationMs += response.durationMs;
      row.maxStepsExceeded ||= response.maxStepsExceeded;
      row.guardTripped ||= response.guardTripped;
      row.suspected.push(response.suspectedService);
      if (response.sentryTraceId) row.sentryTraceIds.push(response.sentryTraceId);
    }
    row.passed = row.turns.length > 0 && row.turns.every((t) => t.passed);
    row.passedStrict = row.turns.length > 0 && row.turns.every((t) => t.passedStrict);
  } catch (err) {
    row.error = err instanceof Error ? err.message : String(err);
  }
  return row;
}

export function buildSummary(rows: RunRow[], meta: Record<string, string | number>, variants: AgentVariant[]): string {
  const lines: string[] = ['# TraceDetective — ablation + held-out matrix', ''];
  for (const [k, v] of Object.entries(meta)) lines.push(`- **${k}**: ${v}`);
  lines.push(
    '',
    '> **How to read the ablation rows.** v2-no-integrity and v2-no-correlation keep the v2 protocol prompt, which still',
    '> tells the model to use the removed field / tool. Those rows measure "v2 with that piece missing and the prompt',
    '> unchanged", not the isolated net contribution of the piece.',
    '',
  );

  for (const suite of ['core', 'heldout'] as const) {
    const suiteRows = rows.filter((r) => r.suite === suite);
    if (suiteRows.length === 0) continue;
    const scenarioIds = Array.from(new Set(suiteRows.map((r) => r.scenarioId)));
    const repeats = Array.from(new Set(suiteRows.map((r) => r.repeat))).sort((a, b) => a - b);
    lines.push(`## Suite: ${suite} (${scenarioIds.length} scenarios × ${repeats.length} repeats)`, '');
    lines.push(
      '| Variant | Accuracy, lenient | Accuracy, strict | Per repeat (lenient / strict) | Avg input tok | Avg tool calls | Empty results / run | p50 ms | p95 ms | Step-cap hits | Guard trips | Errors |',
      '| :--- | ---: | ---: | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    );
    for (const v of variants) {
      const vr = suiteRows.filter((r) => r.variant === v);
      if (vr.length === 0) continue;
      const passed = vr.filter((r) => r.passed).length;
      const passedStrict = vr.filter((r) => r.passedStrict).length;
      const pct = (k: number) => `${k}/${vr.length} (${((k / vr.length) * 100).toFixed(1)}%)`;
      const perRepeat = repeats
        .map((rep) => {
          const rr = vr.filter((r) => r.repeat === rep);
          return `${rr.filter((r) => r.passed).length} / ${rr.filter((r) => r.passedStrict).length} of ${rr.length}`;
        })
        .join(', ');
      lines.push(
        `| ${v} | ${pct(passed)} | ${pct(passedStrict)} | ${perRepeat} | ${mean(vr.map((r) => r.inputTokens))} | ${(vr.reduce((a, r) => a + r.toolCalls, 0) / vr.length).toFixed(1)} | ${(vr.reduce((a, r) => a + r.emptyToolResults, 0) / vr.length).toFixed(1)} | ${quantile(vr.map((r) => r.durationMs), 0.5)} | ${quantile(vr.map((r) => r.durationMs), 0.95)} | ${vr.filter((r) => r.maxStepsExceeded).length} | ${vr.filter((r) => r.guardTripped).length} | ${vr.filter((r) => r.error).length} |`,
      );
    }
    lines.push('', `### Per scenario (strict passes out of ${repeats.length}; "lenient N" shown only where it differs)`, '');
    lines.push(`| Scenario | Class | Expected | ${variants.join(' | ')} |`, `| :--- | :--- | :--- | ${variants.map(() => ':---:').join(' | ')} |`);
    for (const id of scenarioIds) {
      const sr = suiteRows.filter((r) => r.scenarioId === id);
      const cells = variants.map((v) => {
        const vr = sr.filter((r) => r.variant === v);
        if (vr.length === 0) return '–';
        const l = vr.filter((r) => r.passed).length;
        const st = vr.filter((r) => r.passedStrict).length;
        const wrong = Array.from(new Set(vr.filter((r) => !r.passedStrict).map((r) => r.suspected.join('→'))));
        return `${st}/${vr.length}${l !== st ? `, lenient ${l}` : ''}${wrong.length ? ` (${wrong.join('; ')})` : ''}`;
      });
      lines.push(`| ${id}${sr[0].coDesigned ? ' †' : ''} | ${sr[0].failureClass} | \`${sr[0].expectedService}\` | ${cells.join(' | ')} |`);
    }
    if (suiteRows.some((r) => r.coDesigned)) {
      lines.push('', '† Co-designed with the detector before the freeze — not an independent held-out probe.');
    }
    lines.push(
      '',
      'Lenient = the original scoring: an accepted service named anywhere in the answer counts. Strict = the parsed',
      '"Suspected root cause service" must equal an accepted service. Held-out scenarios are always scored strictly.',
      'Every strict FAIL must be read by hand before it is reported: the parser can misread free-form answers.',
      '',
    );
  }
  return lines.join('\n');
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      suite: { type: 'string', default: 'all' },
      repeats: { type: 'string', default: '3' },
      variants: { type: 'string', default: MATRIX_VARIANTS.join(',') },
      scenarios: { type: 'string' },
      out: { type: 'string' },
      // Sensitivity check: empty the sandbox before EVERY scenario, so an agent can only see
      // the traces / logs of the scenario it is diagnosing (default: one reset per repeat).
      'reset-per-scenario': { type: 'boolean', default: false },
    },
  });
  const suite = values.suite === 'core' || values.suite === 'heldout' ? values.suite : 'all';
  const repeats = Math.max(1, Number(values.repeats) || 1);
  const variants = String(values.variants)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const bad = variants.filter((v) => !isAgentVariant(v));
  if (bad.length > 0) {
    console.error(`❌ Unknown variant(s): ${bad.join(', ')}. Known: ${ALL_VARIANTS.join(', ')}`);
    process.exit(1);
  }
  if (!process.env.DASHSCOPE_API_KEY?.trim()) {
    console.error('❌ DASHSCOPE_API_KEY is required. Fill .env first.');
    process.exit(1);
  }
  try {
    await fetchJson(`${SANDBOX_BASE_URL}/health`);
  } catch {
    console.error(`❌ otel-sandbox is not running on ${SANDBOX_BASE_URL}. Start it with: npm run dev:sandbox`);
    process.exit(1);
  }

  let { scenarios } = await fetchJson<{ scenarios: ScenarioMetadata[] }>(`${SANDBOX_BASE_URL}/scenarios?suite=${suite}`);
  if (values.scenarios) {
    const wanted = new Set(values.scenarios.split(',').map((s) => s.trim()));
    scenarios = scenarios.filter((s) => wanted.has(s.id));
  }
  const model = process.env.MODEL_NAME || DEFAULT_MODEL;
  const startedAt = new Date();
  const stamp = startedAt.toISOString().replace(/[:.]/g, '-');
  const outDir = path.resolve(process.cwd(), values.out ?? path.join('docs', 'eval-matrix', stamp));
  const sessionPrefix = `mx_${Date.now().toString(36)}`;
  const variantList = variants as AgentVariant[];

  console.log(
    `Matrix: ${scenarios.length} scenarios × ${variantList.length} variants × ${repeats} repeats = ${scenarios.length * variantList.length * repeats} runs (model=${model}, sentry=${SENTRY_ENABLED})`,
  );

  const rows: RunRow[] = [];
  for (let rep = 1; rep <= repeats; rep++) {
    await fetchJson(`${SANDBOX_BASE_URL}/api/reset`, { method: 'POST' });
    console.log(`\n— repeat ${rep}/${repeats} (sandbox reset)`);
    for (const sc of scenarios) {
      if (values['reset-per-scenario']) {
        await fetchJson(`${SANDBOX_BASE_URL}/api/reset`, { method: 'POST' });
      }
      const trigger = await fetchJson<ScenarioTriggerResult>(`${SANDBOX_BASE_URL}/scenarios/${encodeURIComponent(sc.id)}/trigger`, {
        method: 'POST',
      });
      trigger.scenario = { ...trigger.scenario, suite: sc.suite };
      const gt = await fetchJson<ScenarioGroundTruth>(`${SANDBOX_BASE_URL}/api/eval/ground-truth/${encodeURIComponent(sc.id)}`);
      const cells: string[] = [];
      for (const v of variantList) {
        const row = await runVariant(v, rep, sessionPrefix, trigger, gt);
        rows.push(row);
        cells.push(`${v}=${row.error ? 'ERR' : row.passedStrict ? 'PASS' : row.passed ? 'PASS(lenient-only)' : 'FAIL'}`);
      }
      console.log(`• [${sc.suite}] ${sc.id}: ${cells.join(' ')}`);
    }
  }

  const meta = {
    Generated: new Date().toISOString(),
    Started: startedAt.toISOString(),
    Model: model,
    'Base URL': process.env.DASHSCOPE_BASE_URL || DEFAULT_BASE_URL,
    Suite: suite,
    Repeats: repeats,
    'Store isolation': values['reset-per-scenario']
      ? 'per scenario (only the diagnosed scenario is in the sandbox)'
      : 'per repeat (all scenarios of a repeat share one sandbox)',
    'Git commit': process.env.GIT_COMMIT ?? 'n/a',
  };
  await fs.mkdir(outDir, { recursive: true });
  await fs.writeFile(path.join(outDir, 'results.json'), JSON.stringify({ meta, variants: variantList, rows }, null, 2), 'utf8');
  await fs.writeFile(path.join(outDir, 'summary.md'), buildSummary(rows, meta, variantList), 'utf8');
  console.log(`\nSaved ${path.relative(process.cwd(), outDir)}/results.json and summary.md`);

  if (SENTRY_ENABLED) {
    console.log('Flushing Sentry traces...');
    await Sentry.flush(15000);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error('❌ matrix failed:', err);
    process.exit(1);
  });
}
