/**
 * Builds docs/replay-data.json (format 2) for the static replay site.
 *
 * Usage (otel-sandbox :4100 and agent-server :4200 must be running, e.g. `npm run dev`):
 *   npm run replay:matrix -- --matrix docs/eval-matrix/<run-a> --matrix docs/eval-matrix/<run-b>
 *   (optional) --single docs/replay-single-run.json   # a single v1-vs-v2 run written by `npm run eval`
 *
 * - Each --matrix directory becomes one dataset: variants × scenarios × repeats, with lenient and
 *   strict verdicts exactly as recorded in its results.json.
 * - A single v1-vs-v2 run with its own waterfalls (default docs/replay-2026-12-20.json, the
 *   original Dec 20 run; override with --single) is appended as the last dataset. Its verdicts are re-scored strictly with the current parser;
 *   the lenient verdict is the one recorded on Dec 20.
 * - Matrix runs did not keep trace snapshots, so their waterfalls are re-generated here: every
 *   scenario is triggered once on a freshly reset sandbox. Span structure and faults match the
 *   recorded runs; trace IDs, order IDs and timings do not.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { inferSuspectedService } from '../agent/detective.js';
import { SANDBOX_BASE_URL } from '../agent/tools.js';
import { getScenarioGroundTruth, scenariosForSuite } from '../otel-sandbox/scenarios.js';
import type { DiagnoseResponse, ScenarioTriggerResult, ToolCallRecord, WaterfallPayload } from '../shared/types.js';
import { scoreTurn } from './run-eval.js';

const DOCS_DIR = path.resolve(process.cwd(), 'docs');
const DEFAULT_SINGLE_RUN = path.join(DOCS_DIR, 'replay-2026-12-20.json');
const OUT_FILE = path.join(DOCS_DIR, 'replay-data.json');
const AGENT_BASE_URL = process.env.AGENT_BASE_URL || `http://localhost:${process.env.AGENT_PORT || 4200}`;
const PREVIEW_CHARS = 600;

interface MatrixTurn {
  turnIndex: number;
  prompt: string;
  passed: boolean;
  passedStrict: boolean;
  notes: string[];
  response: DiagnoseResponse;
}

interface MatrixRow {
  repeat: number;
  scenarioId: string;
  suite: string;
  variant: string;
  passed: boolean;
  passedStrict: boolean;
  inputTokens: number;
  outputTokens: number;
  toolCalls: number;
  emptyToolResults: number;
  durationMs: number;
  maxStepsExceeded: boolean;
  guardTripped: boolean;
  error?: string;
  turns: MatrixTurn[];
}

interface MatrixFile {
  meta: Record<string, string | number>;
  variants: string[];
  rows: MatrixRow[];
}

interface LegacyMode {
  passed: boolean;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalDurationMs: number;
  totalToolCalls: number;
  turns: Array<{ turnIndex: number; prompt: string; passed: boolean; notes: string[]; response: DiagnoseResponse }>;
}

interface LegacyFile {
  generatedAt: string;
  model: string;
  cases: Array<{ scenarioId: string; v1: LegacyMode; v2: LegacyMode; waterfall?: WaterfallPayload }>;
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const text = await res.text();
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}: ${text.slice(0, 200)}`);
  return JSON.parse(text) as T;
}

function slimToolCall(tc: ToolCallRecord) {
  return {
    name: tc.name,
    args: tc.args,
    resultPreview: (tc.resultPreview || '').slice(0, PREVIEW_CHARS),
    resultBytes: tc.resultBytes,
    resultCount: tc.resultCount,
    durationMs: tc.durationMs,
    isError: tc.isError,
  };
}

function slimResponse(r: DiagnoseResponse) {
  return {
    agentName: r.agentName,
    variant: r.variant,
    turnNumber: r.turnNumber,
    answer: r.answer,
    suspectedService: r.suspectedService,
    usage: { inputTokens: r.usage?.inputTokens ?? 0, outputTokens: r.usage?.outputTokens ?? 0 },
    durationMs: r.durationMs,
    llmCalls: r.llmCalls,
    guardTripped: r.guardTripped,
    maxStepsExceeded: r.maxStepsExceeded,
    sentryTraceId: r.sentryTraceId,
    toolCalls: (r.toolCalls || []).map(slimToolCall),
  };
}

function quantile(xs: number[], p: number): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil(s.length * p) - 1))];
}

function summarize(runs: Array<{ suite: string; passed: boolean; passedStrict: boolean; inputTokens: number; durationMs: number }>) {
  const bySuite: Record<string, unknown> = {};
  for (const suite of ['core', 'heldout']) {
    const rs = runs.filter((r) => r.suite === suite);
    if (rs.length === 0) continue;
    bySuite[suite] = {
      n: rs.length,
      strict: rs.filter((r) => r.passedStrict).length,
      lenient: rs.filter((r) => r.passed).length,
      avgInputTokens: Math.round(rs.reduce((a, r) => a + r.inputTokens, 0) / rs.length),
      p50DurationMs: quantile(rs.map((r) => r.durationMs), 0.5),
    };
  }
  return bySuite;
}

async function loadMatrixDataset(dir: string) {
  const file = JSON.parse(await fs.readFile(path.join(dir, 'results.json'), 'utf8')) as MatrixFile;
  const isolated = typeof file.meta['Store isolation'] === 'string' && String(file.meta['Store isolation']).startsWith('per scenario');
  const repeats = Number(file.meta.Repeats) || Math.max(...file.rows.map((r) => r.repeat));
  const runs: Record<string, Record<string, unknown[]>> = {};
  for (const row of file.rows) {
    runs[row.scenarioId] ??= {};
    runs[row.scenarioId][row.variant] ??= Array.from({ length: repeats }, () => null);
    runs[row.scenarioId][row.variant][row.repeat - 1] = {
      passed: row.passed,
      passedStrict: row.passedStrict,
      inputTokens: row.inputTokens,
      outputTokens: row.outputTokens,
      toolCalls: row.toolCalls,
      emptyToolResults: row.emptyToolResults,
      durationMs: row.durationMs,
      guardTripped: row.guardTripped,
      maxStepsExceeded: row.maxStepsExceeded,
      error: row.error,
      turns: row.turns.map((t) => ({
        prompt: t.prompt,
        passed: t.passed,
        passedStrict: t.passedStrict,
        notes: t.notes,
        response: slimResponse(t.response),
      })),
    };
  }
  const summary: Record<string, unknown> = {};
  for (const v of file.variants) summary[v] = summarize(file.rows.filter((r) => r.variant === v));
  const date = String(file.meta.Started || file.meta.Generated || '').slice(0, 10);
  return {
    id: path.basename(dir),
    label: `${date} · ${file.variants.length} variants · ${isolated ? 'isolated store' : 'shared store'} · ${repeats} repeats`,
    note: isolated
      ? 'Sensitivity check: the sandbox held only the scenario being diagnosed. An unfiltered or lucky log query can see nothing but that scenario, so read this run together with the shared-store run.'
      : 'All scenarios of a repeat share one sandbox store (reset between repeats), as in the original eval.',
    commit: String(file.meta['Git commit'] || ''),
    model: String(file.meta.Model || ''),
    storeIsolation: isolated ? 'per scenario' : 'per repeat',
    repeats,
    variants: file.variants,
    summary,
    runs,
    waterfallNote:
      'Waterfall re-generated for display: same span structure and faults as the recorded runs; trace IDs, order IDs and timings differ.',
  };
}

async function loadLegacyDataset(singleRunFile: string) {
  const file = JSON.parse(await fs.readFile(singleRunFile, 'utf8')) as LegacyFile;
  const runs: Record<string, Record<string, unknown[]>> = {};
  const flat: Array<{ variant: string; suite: string; passed: boolean; passedStrict: boolean; inputTokens: number; durationMs: number }> = [];
  const waterfalls: Record<string, WaterfallPayload> = {};
  for (const c of file.cases) {
    const gt = getScenarioGroundTruth(c.scenarioId);
    if (!gt) throw new Error(`Unknown scenario in legacy replay: ${c.scenarioId}`);
    if (c.waterfall) waterfalls[c.scenarioId] = c.waterfall;
    runs[c.scenarioId] = {};
    for (const variant of ['v1', 'v2'] as const) {
      const m = c[variant];
      const turns = m.turns.map((t) => {
        const reparsed = { ...t.response, suspectedService: inferSuspectedService(t.response.answer) };
        const strict = scoreTurn(t.turnIndex, reparsed, { ...gt, strictService: true });
        return {
          prompt: t.prompt,
          passed: t.passed,
          passedStrict: strict.passed,
          notes: strict.passed ? t.notes : [...t.notes, ...strict.notes.map((n) => `[strict] ${n}`)],
          response: slimResponse(reparsed),
        };
      });
      const run = {
        passed: m.passed,
        passedStrict: turns.length > 0 && turns.every((t) => t.passedStrict),
        inputTokens: m.totalInputTokens,
        outputTokens: m.totalOutputTokens,
        toolCalls: m.totalToolCalls,
        durationMs: m.totalDurationMs,
        turns,
      };
      runs[c.scenarioId][variant] = [run];
      flat.push({ variant, suite: 'core', ...run });
    }
  }
  const summary: Record<string, unknown> = {};
  for (const v of ['v1', 'v2']) summary[v] = summarize(flat.filter((r) => r.variant === v));
  return {
    id: `single-run-${file.generatedAt.slice(0, 10)}`,
    label: `${file.generatedAt.slice(0, 10)} · v1 vs v2 · single run${singleRunFile === DEFAULT_SINGLE_RUN ? ' (first published version)' : ''}`,
    note: 'A single v1-vs-v2 run. Lenient = the verdict recorded by that run; strict is re-scored with the current parser.',
    commit: singleRunFile === DEFAULT_SINGLE_RUN ? '890cc3f' : '',
    model: file.model,
    storeIsolation: 'per run',
    repeats: 1,
    variants: ['v1', 'v2'],
    summary,
    runs,
    waterfalls,
    waterfallNote: 'Waterfall recorded together with this run (same trace IDs as the agent answers).',
  };
}

async function regenerateWaterfalls() {
  const scenarios = [];
  for (const def of scenariosForSuite('all')) {
    const meta = def.metadata;
    await fetchJson(`${SANDBOX_BASE_URL}/api/reset`, { method: 'POST' });
    const trigger = await fetchJson<ScenarioTriggerResult>(
      `${SANDBOX_BASE_URL}/scenarios/${encodeURIComponent(meta.id)}/trigger`,
      { method: 'POST' },
    );
    const qs = new URLSearchParams();
    if (trigger.secondaryTraceId) qs.set('secondaryTraceId', trigger.secondaryTraceId);
    if (trigger.orderId) qs.set('orderId', trigger.orderId);
    const waterfall = await fetchJson<WaterfallPayload>(
      `${AGENT_BASE_URL}/api/traces/${encodeURIComponent(trigger.traceId)}/waterfall?${qs.toString()}`,
    );
    scenarios.push({
      id: meta.id,
      shortLabel: meta.shortLabel,
      title: meta.title,
      suite: meta.suite ?? 'core',
      coDesigned: meta.coDesignedWithDetector === true,
      failureClass: meta.failureClass,
      expectedService: def.groundTruth.expectedService,
      groundTruthSummary: def.groundTruth.summaryExplanation,
      waterfall,
    });
    console.log(`  waterfall ${meta.id}: ${waterfall.primaryTrace.spans.length} spans, ${waterfall.relatedTraces.length} related`);
  }
  await fetchJson(`${SANDBOX_BASE_URL}/api/reset`, { method: 'POST' });
  return scenarios;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: { matrix: { type: 'string', multiple: true }, single: { type: 'string' } },
  });
  const dirs = values.matrix ?? [];
  if (dirs.length === 0) throw new Error('Pass at least one --matrix docs/eval-matrix/<run>');

  const datasets: unknown[] = [];
  for (const dir of dirs) datasets.push(await loadMatrixDataset(path.resolve(dir)));
  datasets.push(await loadLegacyDataset(values.single ? path.resolve(values.single) : DEFAULT_SINGLE_RUN));
  const scenarios = await regenerateWaterfalls();

  const out = { format: 2, generatedAt: new Date().toISOString(), datasets, scenarios };
  await fs.writeFile(OUT_FILE, JSON.stringify(out), 'utf8');
  const kb = Math.round(Buffer.byteLength(JSON.stringify(out)) / 1024);
  console.log(`Saved ${path.relative(process.cwd(), OUT_FILE)} (${kb} KB, ${datasets.length} datasets, ${scenarios.length} scenarios)`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
