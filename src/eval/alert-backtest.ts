/**
 * Backtest the two Sentry monitors against runs whose answers are already scored.
 *
 * The alert side comes from Sentry: `docs/alert-backtest/sentry-export.json` holds the trace ids
 * that each monitor's exact query matches, and the periods during which each monitor was open.
 * The outcome side comes from the committed results files. The two are joined by Sentry trace id.
 *
 * Two words are kept apart throughout:
 *   - a run is FLAGGED when the monitor's query matches its agent span;
 *   - an ALERT is one open period of the live monitor (one alert can cover several flagged runs).
 *
 *   npm run alert:backtest        writes docs/alert-backtest/RESULTS.md and results.json
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const DOCS_DIR = path.resolve(process.cwd(), 'docs');
const OUT_DIR = path.join(DOCS_DIR, 'alert-backtest');

/** The scenario whose rubric is disputed. Section 7 of the long write-up excludes it, so the sandbox rows do too. */
export const DISPUTED_SCENARIO = 'multi-turn-cross-trace-switch';

/**
 * One Demo answer has no "Root cause service:" line but names the right service
 * ("Root Cause: **cart-service**"). RESULTS-V3-RETEST.md counts it as right by service; so does this.
 */
const BY_SERVICE_OVERRIDES: Record<string, boolean> = { '82be9e3162b84ca3ab6f2547eb5a240d': true };

/** A flagged span counts towards an alert that opens within this many minutes of the span's start. */
const ALERT_LAG_MINUTES = 15;

export type Reading = 'strict' | 'lenient' | 'byService' | 'forgiving';
export const DEMO_READINGS: Reading[] = ['strict', 'lenient', 'byService', 'forgiving'];
const READING_LABEL: Record<Reading, string> = {
  strict: 'Strict (as registered)',
  lenient: 'Lenient (as registered)',
  byService: 'By service (post hoc)',
  forgiving: 'Most forgiving (post hoc)',
};

const ENVIRONMENT_NOTE: Record<string, string> = {
  'alert-smoke': 'staged smoke test (H4 on v2)',
  'eval-dynamic-hint': 'evaluation of a later variant, `v2-dynamic-hint`',
  'eval-matrix': 'my scenarios, Dec 21',
  'otel-demo-probe': 'Demo faults, Dec 22',
  'otel-demo-v3-matrix': 'my scenarios rerun, Dec 23',
  'otel-demo-v3-retest': 'Demo faults, Dec 23',
};

export interface Run {
  dataset: string;
  environment: string;
  variant: string;
  caseId: string;
  pick?: string;
  sentryTraceIds: string[];
  harnessGuard: boolean;
  harnessCap: boolean;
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
  { id: 'sandbox-dec21-shared', label: 'My scenarios, Dec 21', file: 'eval-matrix/2026-12-21T08-28-04-240Z/results.json', kind: 'matrix', environment: 'eval-matrix' },
  { id: 'sandbox-dec21-isolated', label: 'My scenarios, Dec 21, isolated store', file: 'eval-matrix/2026-12-21T09-15-42-319Z/results.json', kind: 'matrix', environment: 'eval-matrix' },
  { id: 'sandbox-dec23-rerun', label: 'My scenarios rerun, Dec 23', file: 'otel-demo/retest/matrix-results.json', kind: 'matrix', environment: 'otel-demo-v3-matrix' },
  { id: 'demo-dec22', label: 'Demo faults, Dec 22', file: 'otel-demo/results.json', kind: 'demo', environment: 'otel-demo-probe' },
  { id: 'demo-dec23', label: 'Demo faults, Dec 23', file: 'otel-demo/retest/results.json', kind: 'demo', environment: 'otel-demo-v3-retest' },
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

interface MonitorState {
  detectorId: string;
  issue: string;
  environment: string | null;
  note: string;
  /** Both read from Sentry's detector API. Equal values mean the monitor was never edited. */
  dateCreated: string;
  dateUpdated: string;
  openPeriods: Array<[string, string]>;
}

interface SentryExport {
  fetchedAt: string;
  range: { start: string; end: string };
  environments: string[];
  monitors: { monitor1: MonitorState; monitor2: MonitorState };
  queries: {
    monitor1: {
      monitorName: string;
      monitorCreated: string;
      query: string;
      hits: Record<string, string[]>;
      /** [span start, environment, agent, first 8 characters of the trace id] */
      matchesWhileLive: { spans: Array<[string, string, string, string]> };
    };
    monitor1_untyped: { query: string; hitCount: number };
    monitor2: {
      monitorName: string;
      monitorCreated: string;
      query: string;
      hits: Record<string, Array<[string, number]>>;
      /** [span start, environment, agent, first 8 characters of the trace id, duration in ms] */
      matchTimes: { spans: Array<[string, string, string, string, number]> };
    };
  };
  counts: {
    agentRuns: { query: string; byEnvironment: Record<string, { spans: number; traces: number; maxInputTokens: number }> };
    emptyToolResults: {
      query: string;
      byEnvironment: Record<string, { spans: number; traces: number }>;
      byTrace: Record<string, Record<string, number>>;
    };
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
      harnessGuard: turns.some((t) => t.guardTripped),
      harnessCap: turns.some((t) => t.maxStepsExceeded),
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
        harnessGuard: Boolean(r.guard),
        harnessCap: Boolean(r.stepCap),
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
    { id: 'monitor1', label: 'Monitor 1: loop guard blocked a call, or step cap hit', flagged: inSet(m1) },
    { id: 'empty3', label: '3 or more empty tool results in the run (not a monitor)', flagged: (r) => r.emptyToolResults >= 3 },
    { id: 'empty1', label: 'Any empty tool result (not a monitor)', flagged: (r) => r.emptyToolResults >= 1 },
    { id: 'monitor2', label: 'Monitor 2: more than 500,000 input tokens in one agent turn', flagged: inSet(m2) },
  ];
}

export interface Score {
  runs: number;
  wrong: number;
  flagged: number;
  flaggedAndWrong: number;
}

export function score(runs: Run[], flagged: (run: Run) => boolean, reading: Reading): Score {
  const hit = runs.filter(flagged);
  return {
    runs: runs.length,
    wrong: runs.filter((r) => r.wrong[reading] === true).length,
    flagged: hit.length,
    flaggedAndWrong: hit.filter((r) => r.wrong[reading] === true).length,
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

// ---------- analysis ----------

const frac = (n: number, d: number): string => (d ? `${n}/${d} (${((n / d) * 100).toFixed(1)}%)` : `${n}/${d}`);
const range = (xs: number[]): string => {
  const lo = Math.min(...xs);
  const hi = Math.max(...xs);
  return lo === hi ? String(lo) : `${lo} to ${hi}`;
};
const family = (variant: string): string => (['v1', 'v2', 'v3'].includes(variant) ? variant : 'v3 knock-outs');
const readingsOf = (runs: Run[]): Reading[] => DEMO_READINGS.filter((reading) => runs.every((r) => r.wrong[reading] !== undefined));
const wrongCounts = (runs: Run[]): number[] => readingsOf(runs).map((reading) => runs.filter((r) => r.wrong[reading]).length);
const hhmm = (iso: string): string => `${iso.slice(5, 10)} ${iso.slice(11, 16)}`;

function reconcile(exp: SentryExport, runs: Run[], rules: Rule[]) {
  const monitor1 = rules.find((r) => r.id === 'monitor1') as Rule;
  const monitor2 = rules.find((r) => r.id === 'monitor2') as Rule;
  return exp.environments.map((env) => {
    const inEnv = runs.filter((r) => r.environment === env);
    const labelled = new Set(inEnv.flatMap((r) => r.sentryTraceIds));
    const hits1 = exp.queries.monitor1.hits[env] ?? [];
    const hits2 = (exp.queries.monitor2.hits[env] ?? []).map(([trace]) => trace);
    // Per-trace check, where the export has per-trace counts (the two Demo environments).
    const byTrace = exp.counts.emptyToolResults.byTrace[env];
    let perTrace: { scoredTracesThatDiffer: number; unscoredTraces: number; emptyResultsOnUnscoredTraces: number } | null = null;
    if (byTrace) {
      const harness = new Map<string, number>();
      for (const r of inEnv) harness.set(r.sentryTraceIds[0], r.emptyToolResults);
      const unscored = Object.entries(byTrace).filter(([trace]) => !harness.has(trace));
      perTrace = {
        scoredTracesThatDiffer: [...harness.entries()].filter(([trace, n]) => (byTrace[trace] ?? 0) !== n).length,
        unscoredTraces: unscored.length,
        emptyResultsOnUnscoredTraces: unscored.reduce((s, [, n]) => s + n, 0),
      };
    }
    return {
      environment: env,
      scoredRuns: inEnv.length,
      scoredTraces: labelled.size,
      sentryAgentSpans: exp.counts.agentRuns.byEnvironment[env].spans,
      unscored: exp.unscoredSpans[env] ?? '',
      monitor1Flagged: hits1.length,
      monitor1FlaggedWithoutARun: hits1.filter((t) => !labelled.has(t)),
      monitor1AgreesWithHarness: inEnv.filter((r) => monitor1.flagged(r) === (r.harnessGuard || r.harnessCap)).length,
      monitor2Flagged: hits2.length,
      monitor2FlaggedWithoutARun: hits2.filter((t) => !labelled.has(t)),
      monitor2AgreesWithHarness: inEnv.filter((r) => monitor2.flagged(r) === r.maxTurnInputTokens > 500_000).length,
      emptyResultsHarness: inEnv.reduce((s, r) => s + r.emptyByTurn.reduce((a, b) => a + b, 0), 0),
      emptyResultsSentry: exp.counts.emptyToolResults.byEnvironment[env].spans,
      turnsWithEmptyHarness: inEnv.reduce((s, r) => s + r.emptyByTurn.filter((n) => n > 0).length, 0),
      tracesWithEmptySentry: exp.counts.emptyToolResults.byEnvironment[env].traces,
      perTrace,
      maxInputTokensSentry: exp.counts.agentRuns.byEnvironment[env].maxInputTokens,
    };
  });
}

/** Attach each matching span to the alert (open period) it led to, if any. */
function alerts(periods: Array<[string, string]>, spans: Array<{ start: string; environment: string; agent: string; trace8: string }>, runs: Run[]) {
  const lagMs = ALERT_LAG_MINUTES * 60_000;
  const periodOf = (start: string): number =>
    periods.findIndex(([open, close]) => Date.parse(close) >= Date.parse(start) && Date.parse(open) <= Date.parse(start) + lagMs);
  const runOf = (s: { environment: string; trace8: string }) =>
    runs.find((r) => r.environment === s.environment && r.sentryTraceIds.some((t) => t.startsWith(s.trace8)));
  const rows = periods.map(([open, close], i) => {
    const mine = spans.filter((s) => periodOf(s.start) === i);
    const scored = mine.map(runOf).filter((r): r is Run => r !== undefined);
    return {
      opened: open,
      closed: close,
      environments: [...new Set(mine.map((s) => s.environment))],
      matchingSpans: mine.length,
      agents: [...new Set(mine.map((s) => s.agent))],
      scoredRuns: scored.length,
      wrong: scored.length ? wrongCounts(scored) : [],
    };
  });
  return { rows, spansWithoutAnAlert: spans.filter((s) => periodOf(s.start) === -1) };
}

export function analyse(exp: SentryExport, allRuns: Run[]) {
  const rules = buildRules(exp);
  const rule = (id: Rule['id']) => rules.find((r) => r.id === id) as Rule;
  const of = (dataset: string) => allRuns.filter((r) => r.dataset === dataset);
  const sandbox = (dataset: string) => of(dataset).filter((r) => r.caseId !== DISPUTED_SCENARIO);
  const demo = [...of('demo-dec22'), ...of('demo-dec23')];
  const m1 = rule('monitor1').flagged;
  const m2 = rule('monitor2').flagged;

  // 0. The table in the post: strict reading, one block per test set, with parts that add up to the "all" row,
  //    and a ledger that says which scored runs the table leaves out.
  const shared = sandbox('sandbox-dec21-shared');
  const isKnockOut = (r: Run) => !['v1', 'v2', 'v3'].includes(r.variant);
  const variantsOf = (rs: Run[]) => new Set(rs.map((r) => r.variant)).size;
  const strictRow = (agent: string, rs: Run[]) => ({ agent, ...score(rs, m1, 'strict') });
  const v3Family = demo.filter((r) => r.variant.startsWith('v3'));
  const postTable = {
    myScenarios: [
      strictRow('v1', shared.filter((r) => r.variant === 'v1')),
      strictRow('v2', shared.filter((r) => r.variant === 'v2')),
      strictRow(`v2 minus one fix (${variantsOf(shared.filter(isKnockOut))} variants)`, shared.filter(isKnockOut)),
      strictRow('all', shared),
    ],
    demo: [
      strictRow('v1', demo.filter((r) => r.variant === 'v1')),
      strictRow('v2', demo.filter((r) => r.variant === 'v2')),
      strictRow(`v3 and its ${variantsOf(v3Family.filter(isKnockOut))} ablations`, v3Family),
      strictRow('all', demo),
    ],
  };
  const tally = (what: string, rs: Run[]) => ({ what, runs: rs.length, flagged: rs.filter(m1).length });
  const ledger = {
    all: tally('every scored run', allRuns),
    inTable: tally('the table', [...shared, ...demo]),
    outside: [
      tally('the Dec 21 rerun with an isolated store', of('sandbox-dec21-isolated')),
      tally('the Dec 23 rerun of my scenarios (v2 and v3)', of('sandbox-dec23-rerun')),
      tally('the disputed scenario in the Dec 21 matrix', of('sandbox-dec21-shared').filter((r) => r.caseId === DISPUTED_SCENARIO)),
    ],
  };

  // 1. The same agent in both places.
  const places: Array<{ where: string; runs: Run[] }> = [
    { where: 'My scenarios, Dec 21', runs: sandbox('sandbox-dec21-shared') },
    { where: 'My scenarios rerun, Dec 23', runs: sandbox('sandbox-dec23-rerun') },
    { where: 'Demo faults, Dec 22 and 23', runs: demo },
  ];
  const sameAgent = ['v1', 'v2', 'v3'].flatMap((version) =>
    places
      .map(({ where, runs }) => ({ where, rs: runs.filter((r) => r.variant === version) }))
      .filter(({ rs }) => rs.length > 0)
      .map(({ where, rs }) => {
        const flagged = rs.filter(m1);
        return {
          version,
          where,
          runs: rs.length,
          wrong: wrongCounts(rs),
          flagged: flagged.length,
          flaggedByStepCap: flagged.filter((r) => r.harnessCap).length,
          flaggedAndWrong: readingsOf(rs).map((reading) => flagged.filter((r) => r.wrong[reading]).length),
        };
      }),
  );

  // 2. Pooled, in sample.
  const inSample = rules.map((r) => ({
    rule: r.id,
    shared: score(sandbox('sandbox-dec21-shared'), r.flagged, 'strict'),
    isolated: score(sandbox('sandbox-dec21-isolated'), r.flagged, 'strict'),
    rerunDec23: score(sandbox('sandbox-dec23-rerun'), r.flagged, 'strict'),
  }));

  // 3. Pooled, on the Demo. Monitor 2's threshold was chosen after the Dec 22 session, so only Dec 23 tests it.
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
      wrong: wrongCounts(rs),
      monitor1Flagged: rs.filter(m1).length,
      monitor1FlaggedAndWrong: DEMO_READINGS.map((reading) => rs.filter((r) => m1(r) && r.wrong[reading]).length),
      monitor2Flagged: rs.filter(m2).length,
    };
  });

  const byFault = [...new Set(demo.map((r) => r.caseId))].sort().map((flag) => {
    const rs = demo.filter((r) => r.caseId === flag);
    return {
      flag,
      runs: rs.length,
      distinctTraces: new Set(rs.map((r) => r.pick)).size,
      wrong: wrongCounts(rs),
      monitor1Flagged: rs.filter(m1).length,
      monitor1FlaggedTraces: new Set(rs.filter(m1).map((r) => r.pick)).size,
      monitor2Flagged: rs.filter(m2).length,
      threeOrMoreEmpty: rs.filter(rule('empty3').flagged).length,
    };
  });

  const flaggedDemoRuns = demo.filter(m1).map((r) => ({
    session: r.dataset === 'demo-dec22' ? 'Dec 22' : 'Dec 23',
    version: r.variant,
    fault: r.caseId,
    trace: (r.pick ?? '').slice(0, 8),
    by: r.harnessCap ? 'step cap' : 'loop guard',
    inputTokens: r.maxTurnInputTokens,
    wrong: r.wrong,
  }));

  const quiet = Object.fromEntries(
    DEMO_READINGS.map((reading) => {
      const wrong = demo.filter((r) => r.wrong[reading]);
      const unflagged = wrong.filter((r) => !m1(r) && !m2(r));
      return [reading, { wrong: wrong.length, notFlagged: unflagged.length, noEmptyResultEither: unflagged.filter((r) => r.emptyToolResults === 0).length }];
    }),
  ) as Record<Reading, { wrong: number; notFlagged: number; noEmptyResultEither: number }>;

  const monitor2Hits = demo.filter(m2).map((r) => ({
    dataset: r.dataset,
    version: r.variant,
    fault: r.caseId,
    inputTokens: r.maxTurnInputTokens,
    emptyToolResults: r.emptyToolResults,
    monitor1AlsoFlagged: m1(r),
    wrong: r.wrong,
  }));

  // 4. What the live monitors did.
  const live1 = alerts(
    exp.monitors.monitor1.openPeriods,
    exp.queries.monitor1.matchesWhileLive.spans.map(([start, environment, agent, trace8]) => ({ start, environment, agent, trace8 })),
    allRuns,
  );
  const live2 = alerts(
    exp.monitors.monitor2.openPeriods,
    exp.queries.monitor2.matchTimes.spans.map(([start, environment, agent, trace8]) => ({ start, environment, agent, trace8 })),
    allRuns,
  );
  const [floodStart] = exp.queries.monitor2.matchTimes.spans.find(([, environment]) => environment === 'otel-demo-probe') ?? [''];
  const lastAlertBeforeFlood = exp.monitors.monitor1.openPeriods.filter(([open]) => Date.parse(open) < Date.parse(floodStart)).pop() ?? null;
  const floodRun = demo.find((r) => r.dataset === 'demo-dec22' && m2(r));

  return {
    reconciliation: reconcile(exp, allRuns, rules),
    postTable,
    ledger,
    sameAgent,
    inSample,
    forward,
    byVersion,
    byFault,
    flaggedDemoRuns,
    flaggedDemoTraces: new Set(demo.filter(m1).map((r) => r.pick)).size,
    quiet,
    monitor2Hits,
    live: {
      monitor1: live1,
      monitor2: live2,
      flood: {
        started: floodStart,
        flaggedByMonitor1: floodRun ? m1(floodRun) : null,
        emptyToolResults: floodRun?.emptyToolResults ?? null,
        lastMonitor1AlertBefore: lastAlertBeforeFlood,
        monitor1OpenAtThatTime: exp.monitors.monitor1.openPeriods.some(
          ([open, close]) => Date.parse(open) <= Date.parse(floodStart) + ALERT_LAG_MINUTES * 60_000 && Date.parse(close) >= Date.parse(floodStart),
        ),
      },
      v1SpansFlaggedWhileLive: exp.queries.monitor1.matchesWhileLive.spans.filter(([, , agent]) => agent === 'v1').length,
    },
    untypedQueryHits: exp.queries.monitor1_untyped.hitCount,
    typedQueryHits: exp.environments.reduce((s, env) => s + (exp.queries.monitor1.hits[env] ?? []).length, 0),
    demoRuns: demo.length,
    demoDistinctTraces: new Set(demo.map((r) => r.pick)).size,
  };
}

// ---------- report ----------

function renderMarkdown(exp: SentryExport, a: ReturnType<typeof analyse>): string {
  const rules = buildRules(exp);
  const label = (id: string) => (rules.find((r) => r.id === id) as Rule).label;
  const L: string[] = [];
  L.push('# Backtest of the two Sentry monitors');
  L.push('');
  L.push('Generated by `npm run alert:backtest` (`src/eval/alert-backtest.ts`). Do not edit by hand.');
  L.push('');
  L.push('An alert is useful only if it fires on runs that went wrong and stays quiet on the rest. This file checks');
  L.push('both monitors against every run whose answer is already scored: the scenarios I wrote, and the fault flags');
  L.push('of the OpenTelemetry Demo, which I did not write.');
  L.push('');
  L.push("- **Alert side:** `sentry-export.json`. It holds the trace ids each monitor's exact query matches in Sentry");
  L.push(`  (${exp.range.start} to ${exp.range.end}) and the periods during which each monitor was open.`);
  L.push('- **Outcome side:** the committed results files. Every scored run records its Sentry trace id, and the two');
  L.push('  sides are joined on it.');
  L.push("- **Two words are kept apart.** A run is *flagged* when the monitor's query matches its agent span. An *alert*");
  L.push('  is one open period of the live monitor. One alert can cover several flagged runs.');
  L.push('- **Empty tool results** are not a monitor: the count lives on child spans, not on the agent span. They are');
  L.push('  counted from the results files and checked against Sentry below.');
  L.push('');
  L.push('## When each rule was fixed');
  L.push('');
  L.push('| Rule | Fixed | Watches | Tested on |');
  L.push('| :--- | :--- | :--- | :--- |');
  L.push(`| ${label('monitor1')} | ${exp.queries.monitor1.monitorCreated} (monitor created) | ${exp.monitors.monitor1.environment ?? 'every environment'} | Both Demo sessions and the Dec 23 rerun, live. The Dec 21 matrix ran before it existed, so those rows are query matches on recorded spans. |`);
  L.push('| Empty-result thresholds (any, 3 or more) | Dec 21, commit `86a903e` | not a monitor | Both Demo sessions and the Dec 23 rerun |');
  L.push(`| ${label('monitor2')} | ${exp.queries.monitor2.monitorCreated} (monitor created) | \`${exp.monitors.monitor2.environment}\` | The Dec 23 Demo session only. Its threshold was chosen after the Dec 22 session, so Dec 22 is not a test of it. |`);
  L.push('');
  L.push('## Do Sentry and the results files describe the same runs?');
  L.push('');
  L.push('| Sentry environment | Scored runs (traces) | Agent spans in Sentry | Runs monitor 1 flags, all scored? | Monitor 1 vs the harness flag | Runs monitor 2 flags | Empty tool results: harness / Sentry | Turns with any: harness / Sentry |');
  L.push('| :--- | ---: | ---: | :--- | :--- | ---: | :--- | :--- |');
  for (const r of a.reconciliation) {
    L.push(
      `| \`${r.environment}\` | ${r.scoredRuns} (${r.scoredTraces}) | ${r.sentryAgentSpans} | ${r.monitor1Flagged}, ${r.monitor1FlaggedWithoutARun.length === 0 ? 'yes' : `no: ${r.monitor1FlaggedWithoutARun.join(', ')}`} | agree on ${r.monitor1AgreesWithHarness}/${r.scoredRuns} runs | ${r.monitor2Flagged}${r.monitor2FlaggedWithoutARun.length ? ` (unmatched: ${r.monitor2FlaggedWithoutARun.join(', ')})` : ''} | ${r.emptyResultsHarness} / ${r.emptyResultsSentry} | ${r.turnsWithEmptyHarness} / ${r.tracesWithEmptySentry} |`,
    );
  }
  L.push('');
  L.push('Agent spans that have no scored run:');
  L.push('');
  for (const r of a.reconciliation) L.push(`- \`${r.environment}\`: ${r.unscored}`);
  L.push('');
  L.push('Empty tool results, trace by trace, in the two Demo environments:');
  L.push('');
  for (const r of a.reconciliation) {
    if (!r.perTrace) continue;
    L.push(
      `- \`${r.environment}\`: ${r.perTrace.scoredTracesThatDiffer} scored traces differ between the harness and Sentry. The ${r.emptyResultsSentry - r.emptyResultsHarness} extra results in Sentry sit on ${r.perTrace.unscoredTraces} trace${r.perTrace.unscoredTraces === 1 ? '' : 's'} with no scored run (${r.perTrace.emptyResultsOnUnscoredTraces} results).`,
    );
  }
  L.push('');
  L.push('## The table in the post (monitor 1, strict reading)');
  L.push('');
  L.push(
    `Of the ${a.ledger.all.runs} scored runs, monitor 1 flags ${a.ledger.all.flagged}. The table covers ${a.ledger.inTable.runs} runs and ${a.ledger.inTable.flagged} of the flagged ones.`,
  );
  L.push(`Outside it: ${a.ledger.outside.map((o) => `${o.what} (${o.runs} runs, ${o.flagged} flagged)`).join('; ')}.`);
  L.push('"Wrong" is the strict score: the harness\'s in my scenarios, the pre-registered pass rule on the Demo.');
  L.push('');
  L.push('| Where | Agent | Runs | Wrong | Flagged | Flagged and wrong |');
  L.push('| :--- | :--- | ---: | ---: | ---: | ---: |');
  for (const [where, rows] of [['My scenarios, Dec 21', a.postTable.myScenarios], ['Demo faults, Dec 22 and 23', a.postTable.demo]] as const) {
    rows.forEach((r, i) => {
      const cell = (x: number | string) => (r.agent === 'all' ? `**${x}**` : String(x));
      L.push(`| ${i === 0 ? where : ''} | ${cell(r.agent)} | ${cell(r.runs)} | ${cell(r.wrong)} | ${cell(r.flagged)} | ${cell(r.flaggedAndWrong)} |`);
    });
  }
  L.push('');
  L.push('## Monitor 1, the same agent in both places');
  L.push('');
  L.push('Pooled figures mix different agents: five v2 knock-outs in my scenarios, v3 and its knock-outs on the Demo.');
  L.push('This table holds the agent fixed. Wrong answers are strict in my scenarios (the disputed HMAC scenario');
  L.push('excluded) and a range over four readings on the Demo (defined below).');
  L.push('');
  L.push('| Agent | Where | Runs | Wrong answers | Runs flagged | Of those, wrong |');
  L.push('| :--- | :--- | ---: | :--- | :--- | :--- |');
  for (const r of a.sameAgent) {
    const how = r.flagged ? (r.flaggedByStepCap === r.flagged ? ' (all step cap)' : r.flaggedByStepCap === 0 ? ' (all loop guard)' : ` (${r.flaggedByStepCap} step cap)`) : '';
    const sandbox = r.where.startsWith('My');
    L.push(`| ${r.version} | ${r.where} | ${r.runs} | ${sandbox ? r.wrong[0] : range(r.wrong)} | ${r.flagged}${how} | ${sandbox ? r.flaggedAndWrong[0] : range(r.flaggedAndWrong)} |`);
  }
  L.push('');
  L.push('v1 has no loop guard, so only the step cap can flag it. It hit the cap in my scenarios and never on a Demo');
  L.push('trace.');
  L.push('');
  L.push('## What the live monitors did');
  L.push('');
  L.push(`Monitor 1 has no environment filter. From ${exp.queries.monitor1.monitorCreated.slice(0, 16)}Z on it watched every run in the project. Each row is one alert.`);
  L.push(`A matching span is attached to the alert that opens within ${ALERT_LAG_MINUTES} minutes of the span's start.`);
  L.push('');
  L.push('| Monitor 1 alert (UTC) | Runs | Matching spans | Agents | Scored runs among them | Of those, wrong |');
  L.push('| :--- | :--- | ---: | :--- | ---: | :--- |');
  for (const r of a.live.monitor1.rows) {
    L.push(`| ${hhmm(r.opened)} to ${r.closed.slice(11, 16)} | ${r.environments.map((e) => ENVIRONMENT_NOTE[e] ?? e).join('; ')} | ${r.matchingSpans} | ${r.agents.join(', ')} | ${r.scoredRuns} | ${r.scoredRuns ? range(r.wrong) : 'not scored here'} |`);
  }
  L.push('');
  L.push(`Matching spans that led to no alert: ${a.live.monitor1.spansWithoutAnAlert.length}. v1 spans matched while the monitor was live: ${a.live.v1SpansFlaggedWhileLive}.`);
  L.push('');
  if (a.live.flood.lastMonitor1AlertBefore) {
    L.push(`**The 1,094,292-token run** started at ${hhmm(a.live.flood.started)}Z. Monitor 1 was live. Its last alert before that had closed at`);
    L.push(`${a.live.flood.lastMonitor1AlertBefore[1].slice(11, 16)}Z, and it ${a.live.flood.monitor1OpenAtThatTime ? 'was open' : 'did not open'} for this run: the query ${a.live.flood.flaggedByMonitor1 ? 'matches' : 'does not match'} its span. The run had`);
    L.push(`${a.live.flood.emptyToolResults} empty tool results, so the "3 or more empty results" signal was true for it. The loop guard sets its attribute`);
    L.push('only when it blocks a call, and this run answered before it made another one.');
    L.push('');
  }
  L.push('| Monitor 2 alert (UTC) | Runs | Matching spans | Agents | Scored runs among them | Of those, wrong |');
  L.push('| :--- | :--- | ---: | :--- | ---: | :--- |');
  for (const r of a.live.monitor2.rows) {
    L.push(`| ${hhmm(r.opened)} to ${r.closed.slice(11, 16)} | ${r.environments.map((e) => ENVIRONMENT_NOTE[e] ?? e).join('; ')} | ${r.matchingSpans} | ${r.agents.join(', ')} | ${r.scoredRuns} | ${r.scoredRuns ? range(r.wrong) : 'not scored here'} |`);
  }
  L.push('');
  L.push('## Pooled, in my scenarios (strict scoring, disputed HMAC scenario excluded)');
  L.push('');
  L.push('| Rule | Dec 21, shared store: flagged runs that were wrong | Share of wrong answers flagged | Dec 21, isolated store | Share | Dec 23 rerun (v2, v3) | Share |');
  L.push('| :--- | :--- | :--- | :--- | :--- | :--- | :--- |');
  for (const r of a.inSample) {
    const cell = (s: Score) => [frac(s.flaggedAndWrong, s.flagged), frac(s.flaggedAndWrong, s.wrong)];
    L.push(`| ${label(r.rule)} | ${[...cell(r.shared), ...cell(r.isolated), ...cell(r.rerunDec23)].join(' | ')} |`);
  }
  L.push('');
  L.push(`Runs: ${a.inSample[0].shared.runs} shared, ${a.inSample[0].isolated.runs} isolated, ${a.inSample[0].rerunDec23.runs} in the rerun. The largest agent turn in \`eval-matrix\` used`);
  L.push(`${a.reconciliation[0].maxInputTokensSentry.toLocaleString('en-US')} input tokens, so a 500,000-token rule has nothing to flag here.`);
  L.push('');
  L.push(`## Pooled, on the OpenTelemetry Demo faults (${a.demoRuns} runs on ${a.demoDistinctTraces} distinct traces)`);
  L.push('');
  L.push('A strict miss on the Demo is sometimes the right service under another name, so every figure is given under');
  L.push('four readings of "wrong":');
  L.push('');
  L.push('- **Strict:** the pass rule as pre-registered.');
  L.push('- **Lenient:** the pre-registered lenient rule; `checkout` also counts on the flooded-queue flag.');
  L.push('- **By service:** name forms normalised (`payment-service` = `payment`). Post hoc.');
  L.push('- **Most forgiving:** right under either of the last two, and `checkout` also counts on `paymentUnreachable`,');
  L.push("  which the first pre-registration reports separately because the fault is injected in checkout's client config.");
  L.push('  Post hoc.');
  L.push('');
  L.push('| Rule | Sessions | Reading | Wrong answers | Runs flagged | Flagged runs that were wrong | Share of wrong answers flagged |');
  L.push('| :--- | :--- | :--- | ---: | ---: | :--- | :--- |');
  for (const f of a.forward) {
    for (const reading of DEMO_READINGS) {
      const s = f.byReading[reading];
      L.push(`| ${label(f.rule)} | ${f.sessions} | ${READING_LABEL[reading]} | ${s.wrong} | ${s.flagged} | ${frac(s.flaggedAndWrong, s.flagged)} | ${frac(s.flaggedAndWrong, s.wrong)} |`);
    }
  }
  L.push('');
  L.push(`### The ${a.flaggedDemoRuns.length} Demo runs monitor 1 flags (${a.flaggedDemoTraces} distinct traces)`);
  L.push('');
  L.push('| Session | Agent | Fault | Trace | Flagged by | Input tokens | Wrong (strict / lenient / by service / most forgiving) |');
  L.push('| :--- | :--- | :--- | :--- | :--- | ---: | :--- |');
  for (const r of a.flaggedDemoRuns) {
    L.push(`| ${r.session} | ${r.version} | \`${r.fault}\` | \`${r.trace}\` | ${r.by} | ${r.inputTokens.toLocaleString('en-US')} | ${DEMO_READINGS.map((reading) => (r.wrong[reading] ? 'yes' : 'no')).join(' / ')} |`);
  }
  L.push('');
  L.push('### By agent version');
  L.push('');
  L.push('| Version | Demo runs | Wrong answers (range over the four readings) | Runs monitor 1 flags | Of those, wrong | Runs monitor 2 flags |');
  L.push('| :--- | ---: | :--- | ---: | :--- | ---: |');
  for (const v of a.byVersion) {
    L.push(`| ${v.version} | ${v.runs} | ${range(v.wrong)} | ${v.monitor1Flagged} | ${range(v.monitor1FlaggedAndWrong)} | ${v.monitor2Flagged} |`);
  }
  L.push('');
  L.push('The knock-outs are v3 with one piece removed on purpose.');
  L.push('');
  L.push('### By fault flag');
  L.push('');
  L.push('| Flag | Runs | Distinct traces | Wrong answers (range) | Runs monitor 1 flags (distinct traces) | Runs monitor 2 flags | Runs with 3 or more empty results |');
  L.push('| :--- | ---: | ---: | :--- | :--- | ---: | ---: |');
  for (const f of a.byFault) {
    L.push(`| \`${f.flag}\` | ${f.runs} | ${f.distinctTraces} | ${range(f.wrong)} | ${f.monitor1Flagged} (${f.monitor1FlaggedTraces}) | ${f.monitor2Flagged} | ${f.threeOrMoreEmpty} |`);
  }
  L.push('');
  L.push('### Every run above 500,000 input tokens');
  L.push('');
  L.push('| Session | Version | Fault | Input tokens | Empty tool results | Monitor 1 also flags it | Wrong (strict / by service) |');
  L.push('| :--- | :--- | :--- | ---: | ---: | :--- | :--- |');
  for (const h of a.monitor2Hits) {
    L.push(`| ${h.dataset === 'demo-dec22' ? 'Dec 22 (before monitor 2 existed)' : 'Dec 23'} | ${h.version} | \`${h.fault}\` | ${h.inputTokens.toLocaleString('en-US')} | ${h.emptyToolResults} | ${h.monitor1AlsoFlagged ? 'yes' : 'no'} | ${h.wrong.strict ? 'yes' : 'no'} / ${h.wrong.byService ? 'yes' : 'no'} |`);
  }
  L.push('');
  L.push('Monitor 2 is a cost alert. Every run it flags spent more than half a million input tokens; whether the');
  L.push('answer was also wrong depends on the reading.');
  L.push('');
  L.push('### Wrong answers that no monitor flags');
  L.push('');
  L.push('| Reading | Wrong answers | Flagged by neither monitor | Of those, no empty tool result either |');
  L.push('| :--- | ---: | :--- | :--- |');
  for (const reading of DEMO_READINGS) {
    const q = a.quiet[reading];
    L.push(`| ${READING_LABEL[reading]} | ${q.wrong} | ${frac(q.notFlagged, q.wrong)} | ${frac(q.noEmptyResultEither, q.wrong)} |`);
  }
  L.push('');
  L.push('## A query that parses and never matches');
  L.push('');
  L.push('The same condition as monitor 1, written without the type annotations:');
  L.push('');
  L.push('```text');
  L.push(exp.queries.monitor1_untyped.query);
  L.push('```');
  L.push('');
  L.push(`It matches ${a.untypedQueryHits} spans over the same range and environments. The typed query matches ${a.typedQueryHits}. A monitor built on the`);
  L.push('untyped form would never open.');
  L.push('');
  L.push('## Limits');
  L.push('');
  L.push('- These are repeated runs over a small set of traces, not independent samples. Read the counts, not the');
  L.push(`  percentages. The ${a.flaggedDemoRuns.length} flagged Demo runs sit on ${a.flaggedDemoTraces} distinct traces, most of them one agent on one fault.`);
  L.push("- The Dec 22 session is not a test of monitor 2: its threshold was picked from that session's largest run.");
  const neverEdited = Object.values(exp.monitors).every((m) => m.dateUpdated === m.dateCreated);
  L.push('- Monitor 1 and the empty-result rules were fixed on Dec 21, before any Demo run.');
  L.push(
    neverEdited
      ? `  Neither monitor has been edited since it was created: in Sentry, \`dateUpdated\` equals \`dateCreated\` for both (read ${exp.fetchedAt}).`
      : '  At least one monitor was edited after it was created; see `monitors` in the export.',
  );
  L.push('- Other thresholds (tool calls, tokens below 500,000) would be picked after seeing the outcomes, so none are');
  L.push('  reported.');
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
  console.log(`My scenarios, monitor 1: ${m1?.shared.flaggedAndWrong}/${m1?.shared.flagged} flagged runs were wrong; ${m1?.shared.flaggedAndWrong}/${m1?.shared.wrong} wrong answers flagged.`);
  console.log(`Demo, monitor 1 (strict): ${fwd?.byReading.strict.flaggedAndWrong}/${fwd?.byReading.strict.flagged} flagged runs were wrong; ${fwd?.byReading.strict.flaggedAndWrong}/${fwd?.byReading.strict.wrong} wrong answers flagged.`);
  console.log(`Wrote ${path.relative(process.cwd(), path.join(OUT_DIR, 'RESULTS.md'))} and results.json`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
