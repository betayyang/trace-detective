/**
 * Backtest the two Sentry monitors against runs whose answers are already scored.
 *
 * The alert side comes from Sentry: `docs/alert-backtest/sentry-export.json` holds the trace ids
 * that each monitor's exact query matches. The outcome side comes from the committed results
 * files. The two are joined by Sentry trace id.
 *
 *   npm run alert:backtest        writes docs/alert-backtest/RESULTS.md and results.json
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const DOCS_DIR = path.resolve(process.cwd(), 'docs');
const OUT_DIR = path.join(DOCS_DIR, 'alert-backtest');

/** The scenario whose rubric is disputed. Section 7 of the article excludes it, so the sandbox rows do too. */
export const DISPUTED_SCENARIO = 'multi-turn-cross-trace-switch';

/**
 * One Demo answer has no "Root cause service:" line but names the right service
 * ("Root Cause: **cart-service**"). RESULTS-V3-RETEST.md counts it as right by service; so does this.
 */
const BY_SERVICE_OVERRIDES: Record<string, boolean> = { '82be9e3162b84ca3ab6f2547eb5a240d': true };

export type Reading = 'strict' | 'lenient' | 'byService' | 'forgiving';
export const DEMO_READINGS: Reading[] = ['strict', 'lenient', 'byService', 'forgiving'];
const READING_LABEL: Record<Reading, string> = {
  strict: 'Strict (as registered)',
  lenient: 'Lenient (as registered)',
  byService: 'By service (post hoc)',
  forgiving: 'Most forgiving (any alternative the pre-registrations name)',
};

export interface Run {
  dataset: string;
  environment: string;
  variant: string;
  caseId: string;
  pick?: string;
  sentryTraceIds: string[];
  harnessGuardOrCap: boolean;
  maxTurnInputTokens: number;
  emptyToolResults: number;
  emptyByTurn: number[];
  wrong: Partial<Record<Reading, boolean>>;
}

interface DatasetDef {
  id: string;
  label: string;
  file: string;
  kind: 'matrix' | 'demo';
  environment: string;
}

export const DATASETS: DatasetDef[] = [
  { id: 'sandbox-dec21-shared', label: 'My 17 scenarios, Dec 21, shared store', file: 'eval-matrix/2026-12-21T08-28-04-240Z/results.json', kind: 'matrix', environment: 'eval-matrix' },
  { id: 'sandbox-dec21-isolated', label: 'My 17 scenarios, Dec 21, isolated store', file: 'eval-matrix/2026-12-21T09-15-42-319Z/results.json', kind: 'matrix', environment: 'eval-matrix' },
  { id: 'sandbox-dec23-rerun', label: 'My 17 scenarios rerun, Dec 23 (v2 and v3)', file: 'otel-demo/retest/matrix-results.json', kind: 'matrix', environment: 'otel-demo-v3-matrix' },
  { id: 'demo-dec22', label: 'OpenTelemetry Demo faults, Dec 22', file: 'otel-demo/results.json', kind: 'demo', environment: 'otel-demo-probe' },
  { id: 'demo-dec23', label: 'OpenTelemetry Demo faults, Dec 23', file: 'otel-demo/retest/results.json', kind: 'demo', environment: 'otel-demo-v3-retest' },
];

interface MatrixRow {
  scenarioId: string;
  variant: string;
  passed: boolean;
  passedStrict: boolean;
  emptyToolResults: number;
  sentryTraceIds: string[];
  turns: Array<{
    response: {
      guardTripped: boolean;
      maxStepsExceeded: boolean;
      usage: { inputTokens: number };
      toolCalls: Array<{ resultCount?: number | null }>;
    };
  }>;
}

interface DemoRow {
  flag: string;
  variant: string;
  traceId: string;
  accepted: string[];
  named: string | null;
  pass: boolean;
  inputTokens?: number;
  empty?: number;
  stepCap?: boolean;
  guard?: boolean;
  sentryTraceId?: string;
}

interface SentryExport {
  range: { start: string; end: string };
  environments: string[];
  queries: {
    monitor1: { monitorName: string; monitorCreated: string; query: string; hits: Record<string, string[]> };
    monitor1_untyped: { query: string; hitCount: number };
    monitor2: { monitorName: string; monitorCreated: string; query: string; hits: Record<string, Array<[string, number]>> };
  };
  counts: {
    agentRuns: { query: string; byEnvironment: Record<string, { spans: number; traces: number; maxInputTokens: number }> };
    emptyToolResults: { query: string; byEnvironment: Record<string, { spans: number; traces: number }> };
  };
  unscoredSpans: Record<string, string>;
}

/** `payment-service` and `payment` are the same service; so are `frauddetection` and `fraud-detection`. */
export function normaliseService(name: string | null | undefined): string {
  return (name ?? '')
    .toLowerCase()
    .trim()
    .replace(/[-_ ]?service$/, '')
    .replace(/[-_ ]/g, '');
}

function loadMatrix(def: DatasetDef, rows: MatrixRow[]): Run[] {
  return rows.map((r) => {
    const turns = r.turns.map((t) => t.response);
    return {
      dataset: def.id,
      environment: def.environment,
      variant: r.variant,
      caseId: r.scenarioId,
      sentryTraceIds: r.sentryTraceIds,
      harnessGuardOrCap: turns.some((t) => t.guardTripped || t.maxStepsExceeded),
      maxTurnInputTokens: Math.max(...turns.map((t) => t.usage.inputTokens)),
      emptyToolResults: r.emptyToolResults,
      emptyByTurn: turns.map((t) => t.toolCalls.filter((c) => c.resultCount === 0).length),
      wrong: { strict: !r.passedStrict, lenient: !r.passed },
    };
  });
}

function loadDemo(def: DatasetDef, rows: DemoRow[]): Run[] {
  // Rows without token counts are runs that died on a provider error before answering.
  return rows
    .filter((r) => typeof r.inputTokens === 'number' && typeof r.sentryTraceId === 'string')
    .map((r) => {
      const strict = r.pass === true;
      // The pre-registration's lenient reading: `checkout` also counts on the flooded-queue flag.
      const lenient = strict || (r.flag === 'kafkaQueueProblems' && r.named === 'checkout');
      const byService =
        strict ||
        r.accepted.map(normaliseService).includes(normaliseService(r.named)) ||
        BY_SERVICE_OVERRIDES[r.sentryTraceId as string] === true;
      // The first pre-registration notes that paymentUnreachable is injected in checkout's client config and
      // reports answers naming checkout separately. Only the most forgiving reading counts them as right.
      const checkoutOnUnreachable = r.flag === 'paymentUnreachable' && normaliseService(r.named) === 'checkout';
      return {
        dataset: def.id,
        environment: def.environment,
        variant: r.variant,
        caseId: r.flag,
        pick: r.traceId,
        sentryTraceIds: [r.sentryTraceId as string],
        harnessGuardOrCap: Boolean(r.guard || r.stepCap),
        maxTurnInputTokens: r.inputTokens as number,
        emptyToolResults: r.empty ?? 0,
        emptyByTurn: [r.empty ?? 0],
        wrong: { strict: !strict, lenient: !lenient, byService: !byService, forgiving: !(lenient || byService || checkoutOnUnreachable) },
      };
    });
}

export interface Rule {
  id: 'monitor1' | 'monitor2' | 'empty3' | 'empty1';
  label: string;
  source: string;
  fixedOn: string;
  flagged: (run: Run) => boolean;
}

export function buildRules(exp: SentryExport): Rule[] {
  const m1 = new Map<string, Set<string>>();
  const m2 = new Map<string, Set<string>>();
  for (const env of exp.environments) {
    m1.set(env, new Set(exp.queries.monitor1.hits[env] ?? []));
    m2.set(env, new Set((exp.queries.monitor2.hits[env] ?? []).map(([trace]) => trace)));
  }
  const inSet = (sets: Map<string, Set<string>>) => (run: Run) =>
    run.sentryTraceIds.some((t) => sets.get(run.environment)?.has(t) === true);
  return [
    { id: 'monitor1', label: 'Monitor 1: loop guard tripped or step cap hit', source: 'Sentry monitor query', fixedOn: 'Dec 21', flagged: inSet(m1) },
    { id: 'empty3', label: '3 or more empty tool results in the run', source: 'harness count, checked against Sentry totals', fixedOn: 'Dec 21', flagged: (r) => r.emptyToolResults >= 3 },
    { id: 'empty1', label: 'Any empty tool result', source: 'harness count, checked against Sentry totals', fixedOn: 'Dec 21', flagged: (r) => r.emptyToolResults >= 1 },
    { id: 'monitor2', label: 'Monitor 2: more than 500,000 input tokens in one agent turn', source: 'Sentry monitor query', fixedOn: 'Dec 23', flagged: inSet(m2) },
  ];
}

export interface Score {
  runs: number;
  wrong: number;
  alerts: number;
  alertsOnWrong: number;
  precision: number | null;
  recall: number | null;
}

export function score(runs: Run[], flagged: (run: Run) => boolean, reading: Reading): Score {
  const alerts = runs.filter(flagged);
  const wrong = runs.filter((r) => r.wrong[reading] === true).length;
  const alertsOnWrong = alerts.filter((r) => r.wrong[reading] === true).length;
  return {
    runs: runs.length,
    wrong,
    alerts: alerts.length,
    alertsOnWrong,
    precision: alerts.length ? alertsOnWrong / alerts.length : null,
    recall: wrong ? alertsOnWrong / wrong : null,
  };
}

export async function loadAll(): Promise<{ exp: SentryExport; runs: Run[] }> {
  const read = async <T>(rel: string): Promise<T> => JSON.parse(await fs.readFile(path.join(DOCS_DIR, rel), 'utf8')) as T;
  const exp = await read<SentryExport>('alert-backtest/sentry-export.json');
  const runs: Run[] = [];
  for (const def of DATASETS) {
    const raw = await read<{ rows: unknown[] }>(def.file);
    runs.push(...(def.kind === 'matrix' ? loadMatrix(def, raw.rows as MatrixRow[]) : loadDemo(def, raw.rows as DemoRow[])));
  }
  return { exp, runs };
}

// ---------- report ----------

const pct = (x: number | null): string => (x === null ? 'n/a' : `${(x * 100).toFixed(1)}%`);
const frac = (n: number, d: number): string => (d ? `${n}/${d} (${((n / d) * 100).toFixed(1)}%)` : `${n}/${d}`);
const range = (xs: number[]): string => {
  const lo = Math.min(...xs);
  const hi = Math.max(...xs);
  return lo === hi ? String(lo) : `${lo} to ${hi}`;
};
const family = (variant: string): string => (['v1', 'v2', 'v3'].includes(variant) ? variant : 'v3 knock-outs');

function reconcile(exp: SentryExport, runs: Run[], rules: Rule[]) {
  const monitor1 = rules.find((r) => r.id === 'monitor1') as Rule;
  const monitor2 = rules.find((r) => r.id === 'monitor2') as Rule;
  return exp.environments.map((env) => {
    const inEnv = runs.filter((r) => r.environment === env);
    const labelled = new Set(inEnv.flatMap((r) => r.sentryTraceIds));
    const hits1 = exp.queries.monitor1.hits[env] ?? [];
    const hits2 = (exp.queries.monitor2.hits[env] ?? []).map(([trace]) => trace);
    return {
      environment: env,
      scoredRuns: inEnv.length,
      scoredTraces: labelled.size,
      sentryAgentSpans: exp.counts.agentRuns.byEnvironment[env].spans,
      unscored: exp.unscoredSpans[env] ?? '',
      monitor1Hits: hits1.length,
      monitor1HitsWithoutARun: hits1.filter((t) => !labelled.has(t)),
      monitor1AgreesWithHarness: inEnv.filter((r) => monitor1.flagged(r) === r.harnessGuardOrCap).length,
      monitor2Hits: hits2.length,
      monitor2HitsWithoutARun: hits2.filter((t) => !labelled.has(t)),
      monitor2AgreesWithHarness: inEnv.filter((r) => monitor2.flagged(r) === r.maxTurnInputTokens > 500_000).length,
      emptyResultsHarness: inEnv.reduce((s, r) => s + r.emptyByTurn.reduce((a, b) => a + b, 0), 0),
      emptyResultsSentry: exp.counts.emptyToolResults.byEnvironment[env].spans,
      turnsWithEmptyHarness: inEnv.reduce((s, r) => s + r.emptyByTurn.filter((n) => n > 0).length, 0),
      tracesWithEmptySentry: exp.counts.emptyToolResults.byEnvironment[env].traces,
      maxInputTokensSentry: exp.counts.agentRuns.byEnvironment[env].maxInputTokens,
    };
  });
}

export function analyse(exp: SentryExport, allRuns: Run[]) {
  const rules = buildRules(exp);
  const rule = (id: Rule['id']) => rules.find((r) => r.id === id) as Rule;
  const of = (dataset: string) => allRuns.filter((r) => r.dataset === dataset);
  const sandbox = (dataset: string) => of(dataset).filter((r) => r.caseId !== DISPUTED_SCENARIO);
  const demo = [...of('demo-dec22'), ...of('demo-dec23')];

  const inSample = rules.map((r) => ({
    rule: r.id,
    shared: score(sandbox('sandbox-dec21-shared'), r.flagged, 'strict'),
    isolated: score(sandbox('sandbox-dec21-isolated'), r.flagged, 'strict'),
    rerunDec23: score(sandbox('sandbox-dec23-rerun'), r.flagged, 'strict'),
  }));

  // Monitor 2's threshold was chosen after the Dec 22 session, so only Dec 23 is a forward test for it.
  const forwardRuns = (id: Rule['id']) => (id === 'monitor2' ? of('demo-dec23') : demo);
  const forward = rules.map((r) => ({
    rule: r.id,
    sessions: r.id === 'monitor2' ? 'Dec 23 only' : 'Dec 22 and Dec 23',
    byReading: Object.fromEntries(DEMO_READINGS.map((reading) => [reading, score(forwardRuns(r.id), r.flagged, reading)])) as Record<Reading, Score>,
  }));

  const byVersion = ['v1', 'v2', 'v3', 'v3 knock-outs'].map((fam) => {
    const rs = demo.filter((r) => family(r.variant) === fam);
    return {
      version: fam,
      runs: rs.length,
      wrong: Object.fromEntries(DEMO_READINGS.map((reading) => [reading, rs.filter((r) => r.wrong[reading]).length])) as Record<Reading, number>,
      monitor1Alerts: rs.filter(rule('monitor1').flagged).length,
      monitor1AlertsOnWrong: Object.fromEntries(
        DEMO_READINGS.map((reading) => [reading, rs.filter((r) => rule('monitor1').flagged(r) && r.wrong[reading]).length]),
      ) as Record<Reading, number>,
      monitor2Alerts: rs.filter(rule('monitor2').flagged).length,
    };
  });

  const byFault = [...new Set(demo.map((r) => r.caseId))].sort().map((flag) => {
    const rs = demo.filter((r) => r.caseId === flag);
    return {
      flag,
      runs: rs.length,
      distinctTraces: new Set(rs.map((r) => r.pick)).size,
      wrong: Object.fromEntries(DEMO_READINGS.map((reading) => [reading, rs.filter((r) => r.wrong[reading]).length])) as Record<Reading, number>,
      monitor1Alerts: rs.filter(rule('monitor1').flagged).length,
      monitor2Alerts: rs.filter(rule('monitor2').flagged).length,
      threeOrMoreEmpty: rs.filter(rule('empty3').flagged).length,
    };
  });

  const quiet = Object.fromEntries(
    DEMO_READINGS.map((reading) => {
      const wrong = demo.filter((r) => r.wrong[reading]);
      const noMonitor = wrong.filter((r) => !rule('monitor1').flagged(r) && !rule('monitor2').flagged(r));
      return [reading, { wrong: wrong.length, noMonitorFired: noMonitor.length, noEmptyResultEither: noMonitor.filter((r) => r.emptyToolResults === 0).length }];
    }),
  ) as Record<Reading, { wrong: number; noMonitorFired: number; noEmptyResultEither: number }>;

  const monitor2Hits = demo.filter(rule('monitor2').flagged).map((r) => ({
    dataset: r.dataset,
    version: r.variant,
    fault: r.caseId,
    inputTokens: r.maxTurnInputTokens,
    monitor1AlsoFired: rule('monitor1').flagged(r),
    wrong: r.wrong,
  }));

  return {
    reconciliation: reconcile(exp, allRuns, rules),
    inSample,
    forward,
    byVersion,
    byFault,
    quiet,
    monitor2Hits,
    untypedQueryHits: exp.queries.monitor1_untyped.hitCount,
    demoRuns: demo.length,
    demoDistinctTraces: new Set(demo.map((r) => r.pick)).size,
  };
}

function renderMarkdown(exp: SentryExport, a: ReturnType<typeof analyse>): string {
  const rules = buildRules(exp);
  const label = (id: string) => (rules.find((r) => r.id === id) as Rule).label;
  const L: string[] = [];
  L.push('# Backtest of the two Sentry monitors');
  L.push('');
  L.push('Generated by `npm run alert:backtest` (`src/eval/alert-backtest.ts`). Do not edit by hand.');
  L.push('');
  L.push('An alert is useful only if it fires on runs that went wrong and stays quiet on the rest. This file checks');
  L.push('both monitors against every run whose answer is already scored: the scenarios I wrote (where monitor 1 was');
  L.push('measured before I enabled it) and the fault flags of the OpenTelemetry Demo (which I did not write).');
  L.push('');
  L.push('- **Alert side:** `sentry-export.json`, the trace ids each monitor\'s exact query matches in Sentry');
  L.push(`  (${exp.range.start} to ${exp.range.end}).`);
  L.push('- **Outcome side:** the committed results files. Every scored run records its Sentry trace id, and the two');
  L.push('  sides are joined on it.');
  L.push('- **Empty tool results** are not a monitor: the count lives on child spans, not on the agent span. They are');
  L.push('  counted from the results files, and the totals are checked against Sentry below.');
  L.push('');
  L.push('## When each rule was fixed');
  L.push('');
  L.push('| Rule | Fixed | Before which data |');
  L.push('| :--- | :--- | :--- |');
  L.push(`| ${label('monitor1')} | ${exp.queries.monitor1.monitorCreated} (monitor created) | Both Demo sessions and the Dec 23 rerun |`);
  L.push('| Empty-result thresholds (any, 3 or more) | Dec 21, commit `86a903e` | Both Demo sessions and the Dec 23 rerun |');
  L.push(`| ${label('monitor2')} | ${exp.queries.monitor2.monitorCreated} (monitor created) | The Dec 23 Demo session only. Its threshold was chosen after the Dec 22 session, so Dec 22 is not a test of it. |`);
  L.push('');
  L.push('## Do Sentry and the results files describe the same runs?');
  L.push('');
  L.push('| Sentry environment | Scored runs (traces) | Agent spans in Sentry | Monitor 1 hits, all on scored runs? | Monitor 1 vs the harness flag | Monitor 2 hits | Empty tool results: harness / Sentry | Turns with any: harness / Sentry |');
  L.push('| :--- | ---: | ---: | :--- | :--- | ---: | :--- | :--- |');
  for (const r of a.reconciliation) {
    L.push(
      `| \`${r.environment}\` | ${r.scoredRuns} (${r.scoredTraces}) | ${r.sentryAgentSpans} | ${r.monitor1Hits}, ${r.monitor1HitsWithoutARun.length === 0 ? 'yes' : `no: ${r.monitor1HitsWithoutARun.join(', ')}`} | agree on ${r.monitor1AgreesWithHarness}/${r.scoredRuns} runs | ${r.monitor2Hits}${r.monitor2HitsWithoutARun.length ? ` (unmatched: ${r.monitor2HitsWithoutARun.join(', ')})` : ''} | ${r.emptyResultsHarness} / ${r.emptyResultsSentry} | ${r.turnsWithEmptyHarness} / ${r.tracesWithEmptySentry} |`,
    );
  }
  L.push('');
  L.push('Agent spans that have no scored run:');
  L.push('');
  for (const r of a.reconciliation) L.push(`- \`${r.environment}\`: ${r.unscored}.`);
  L.push('');
  L.push('Where Sentry has more empty tool results than the harness, the extra ones sit on those unscored spans.');
  L.push('');
  L.push('## In sample: the scenarios I wrote (strict scoring, disputed HMAC scenario excluded)');
  L.push('');
  L.push('| Rule | Dec 21, shared store: alerts on wrong answers | catches | Dec 21, isolated store | catches | Dec 23 rerun (v2, v3) | catches |');
  L.push('| :--- | :--- | :--- | :--- | :--- | :--- | :--- |');
  for (const r of a.inSample) {
    const cell = (s: Score) => [frac(s.alertsOnWrong, s.alerts), frac(s.alertsOnWrong, s.wrong)];
    L.push(`| ${label(r.rule)} | ${[...cell(r.shared), ...cell(r.isolated), ...cell(r.rerunDec23)].join(' | ')} |`);
  }
  L.push('');
  L.push(`Runs: ${a.inSample[0].shared.runs} shared, ${a.inSample[0].isolated.runs} isolated, ${a.inSample[0].rerunDec23.runs} in the rerun. The largest agent turn in \`eval-matrix\` used`);
  L.push(`${a.reconciliation[0].maxInputTokensSentry.toLocaleString('en-US')} input tokens, so a 500,000-token rule has nothing to fire on here.`);
  L.push('');
  L.push(`## Forward test: OpenTelemetry Demo faults (${a.demoRuns} runs on ${a.demoDistinctTraces} distinct traces)`);
  L.push('');
  L.push('A strict miss on the Demo is sometimes the right service under another name, so every figure is given under');
  L.push('four readings of "wrong":');
  L.push('');
  L.push('- **Strict:** the pass rule as pre-registered.');
  L.push('- **Lenient:** the pre-registered lenient rule; `checkout` also counts on the flooded-queue flag.');
  L.push('- **By service:** name forms normalised (`payment-service` = `payment`). Post hoc.');
  L.push('- **Most forgiving:** right under either of the last two, and `checkout` also counts on `paymentUnreachable`,');
  L.push('  which the first pre-registration reports separately because the fault is injected in checkout\'s client config.');
  L.push('');
  L.push('| Rule | Sessions | Reading | Wrong answers | Alerts | Alerts on wrong answers | Share of wrong answers caught |');
  L.push('| :--- | :--- | :--- | ---: | ---: | :--- | :--- |');
  for (const f of a.forward) {
    for (const reading of DEMO_READINGS) {
      const s = f.byReading[reading];
      L.push(`| ${label(f.rule)} | ${f.sessions} | ${READING_LABEL[reading]} | ${s.wrong} | ${s.alerts} | ${frac(s.alertsOnWrong, s.alerts)} | ${frac(s.alertsOnWrong, s.wrong)} |`);
    }
  }
  L.push('');
  L.push('### Monitor 1 by agent version');
  L.push('');
  L.push('| Version | Demo runs | Wrong answers (range over the four readings) | Monitor 1 alerts | Of those, on wrong answers | Monitor 2 alerts |');
  L.push('| :--- | ---: | :--- | ---: | :--- | ---: |');
  for (const v of a.byVersion) {
    L.push(`| ${v.version} | ${v.runs} | ${range(Object.values(v.wrong))} | ${v.monitor1Alerts} | ${range(Object.values(v.monitor1AlertsOnWrong))} | ${v.monitor2Alerts} |`);
  }
  L.push('');
  L.push('v1 has no loop guard and never reached the step cap on a Demo trace, so monitor 1 cannot see it there.');
  L.push('The knock-outs are v3 with one piece removed on purpose.');
  L.push('');
  L.push('### By fault flag');
  L.push('');
  L.push('| Flag | Runs | Distinct traces | Wrong answers (range) | Monitor 1 alerts | Monitor 2 alerts | Runs with 3 or more empty results |');
  L.push('| :--- | ---: | ---: | :--- | ---: | ---: | ---: |');
  for (const f of a.byFault) {
    L.push(`| \`${f.flag}\` | ${f.runs} | ${f.distinctTraces} | ${range(Object.values(f.wrong))} | ${f.monitor1Alerts} | ${f.monitor2Alerts} | ${f.threeOrMoreEmpty} |`);
  }
  L.push('');
  L.push('### Every monitor 2 hit');
  L.push('');
  L.push('| Session | Version | Fault | Input tokens | Monitor 1 also fired | Wrong (strict / by service) |');
  L.push('| :--- | :--- | :--- | ---: | :--- | :--- |');
  for (const h of a.monitor2Hits) {
    L.push(`| ${h.dataset === 'demo-dec22' ? 'Dec 22 (before the monitor existed)' : 'Dec 23'} | ${h.version} | \`${h.fault}\` | ${h.inputTokens.toLocaleString('en-US')} | ${h.monitor1AlsoFired ? 'yes' : 'no'} | ${h.wrong.strict ? 'yes' : 'no'} / ${h.wrong.byService ? 'yes' : 'no'} |`);
  }
  L.push('');
  L.push('Monitor 2 is a cost alert. Every hit is a run that spent more than half a million input tokens; whether the');
  L.push('answer was also wrong depends on the reading.');
  L.push('');
  L.push('### Wrong answers that no monitor caught');
  L.push('');
  L.push('| Reading | Wrong answers | Neither monitor fired | Of those, no empty tool result either |');
  L.push('| :--- | ---: | :--- | :--- |');
  for (const reading of DEMO_READINGS) {
    const q = a.quiet[reading];
    L.push(`| ${READING_LABEL[reading]} | ${q.wrong} | ${frac(q.noMonitorFired, q.wrong)} | ${frac(q.noEmptyResultEither, q.wrong)} |`);
  }
  L.push('');
  L.push('## A query that parses and never fires');
  L.push('');
  L.push('The same condition as monitor 1, written without the type annotations:');
  L.push('');
  L.push('```text');
  L.push(exp.queries.monitor1_untyped.query);
  L.push('```');
  L.push('');
  L.push(`It matches ${a.untypedQueryHits} spans over the same range. The typed query matches ${a.reconciliation.reduce((s, r) => s + r.monitor1Hits, 0)}. A monitor built on the`);
  L.push('untyped form would look healthy for ever.');
  L.push('');
  L.push('## Limits');
  L.push('');
  L.push('- These are repeated runs over a small set of traces, not independent samples. Read the counts, not the');
  L.push('  percentages, wherever the denominator is small.');
  L.push('- The Dec 22 session is not a test of monitor 2: its threshold was picked from that session\'s largest run.');
  L.push('- No threshold here was tuned on the Demo runs. Other thresholds (tool calls, tokens below 500,000) would be');
  L.push('  picked after seeing the outcomes, so none are reported.');
  L.push('- One model, one Demo version, two sessions.');
  L.push('');
  return L.join('\n');
}

async function main() {
  const { exp, runs } = await loadAll();
  const analysis = analyse(exp, runs);
  await fs.mkdir(OUT_DIR, { recursive: true });
  await fs.writeFile(path.join(OUT_DIR, 'results.json'), `${JSON.stringify(analysis, null, 2)}\n`);
  await fs.writeFile(path.join(OUT_DIR, 'RESULTS.md'), renderMarkdown(exp, analysis));
  const m1 = analysis.inSample.find((r) => r.rule === 'monitor1');
  const fwd = analysis.forward.find((r) => r.rule === 'monitor1');
  console.log(`In sample, monitor 1: ${m1?.shared.alertsOnWrong}/${m1?.shared.alerts} alerts on wrong answers, ${pct(m1?.shared.recall ?? null)} of wrong answers caught.`);
  console.log(`Demo, monitor 1 (strict): ${fwd?.byReading.strict.alertsOnWrong}/${fwd?.byReading.strict.alerts} alerts on wrong answers, ${pct(fwd?.byReading.strict.recall ?? null)} caught.`);
  console.log(`Wrote ${path.relative(process.cwd(), path.join(OUT_DIR, 'RESULTS.md'))} and results.json`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
