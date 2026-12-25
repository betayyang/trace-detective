import assert from 'node:assert/strict';
import test from 'node:test';
import { analyse, loadAll, normaliseService } from '../eval/alert-backtest.js';

test('service names are compared by service, not by spelling', () => {
  assert.equal(normaliseService('payment-service'), normaliseService('payment'));
  assert.equal(normaliseService('frauddetection'), normaliseService('fraud-detection'));
  assert.notEqual(normaliseService('kafka-consumer'), normaliseService('fraud-detection'));
  assert.notEqual(normaliseService('unparsed'), normaliseService('cart'));
});

test('backtest: every flagged trace belongs to a scored run and agrees with the harness', async () => {
  const { exp, runs } = await loadAll();
  const a = analyse(exp, runs);
  assert.equal(a.reconciliation.length, 4);
  for (const r of a.reconciliation) {
    assert.deepEqual(r.monitor1FlaggedWithoutARun, [], `${r.environment}: monitor 1 flags a trace with no scored run`);
    assert.deepEqual(r.monitor2FlaggedWithoutARun, [], `${r.environment}: monitor 2 flags a trace with no scored run`);
    assert.equal(r.monitor1AgreesWithHarness, r.scoredRuns, `${r.environment}: monitor 1 vs harness flag`);
    assert.equal(r.monitor2AgreesWithHarness, r.scoredRuns, `${r.environment}: monitor 2 vs harness tokens`);
    assert.ok(r.emptyResultsHarness <= r.emptyResultsSentry, `${r.environment}: harness counts more empty results than Sentry`);
    if (r.perTrace) {
      // Trace by trace: scored runs match Sentry exactly, and the surplus sits on unscored traces.
      assert.equal(r.perTrace.scoredTracesThatDiffer, 0, `${r.environment}: empty-result counts differ on a scored trace`);
      assert.equal(r.perTrace.emptyResultsOnUnscoredTraces, r.emptyResultsSentry - r.emptyResultsHarness);
    }
  }
});

test('backtest: the table in the post adds up, and the ledger accounts for every scored run', async () => {
  const { exp, runs } = await loadAll();
  const a = analyse(exp, runs);
  const cells = (r: { runs: number; wrong: number; flagged: number; flaggedAndWrong: number }) => [r.runs, r.wrong, r.flagged, r.flaggedAndWrong];
  for (const rows of [a.postTable.myScenarios, a.postTable.demo]) {
    const parts = rows.slice(0, -1).map(cells);
    const all = cells(rows[rows.length - 1]);
    assert.deepEqual(parts.reduce((sum, p) => sum.map((x, i) => x + p[i]), [0, 0, 0, 0]), all);
  }
  // The rows as printed in the post.
  assert.deepEqual(a.postTable.myScenarios.map(cells), [[48, 26, 5, 5], [48, 3, 4, 2], [240, 27, 17, 12], [336, 56, 26, 19]]);
  assert.deepEqual(a.postTable.demo.map(cells), [[37, 16, 0, 0], [43, 16, 7, 7], [50, 6, 5, 2], [130, 38, 12, 9]]);
  assert.deepEqual(a.postTable.myScenarios.map((r) => r.agent), ['v1', 'v2', 'v2 minus one fix (5 variants)', 'all']);
  assert.deepEqual(a.postTable.demo.map((r) => r.agent), ['v1', 'v2', 'v3 and its 2 ablations', 'all']);
  // 742 scored runs, 59 flagged: the same 59 that Sentry's typed query matches. 466 and 38 are in the table.
  assert.deepEqual([a.ledger.all.runs, a.ledger.all.flagged], [742, 59]);
  assert.equal(a.ledger.all.flagged, a.typedQueryHits);
  assert.deepEqual([a.ledger.inTable.runs, a.ledger.inTable.flagged], [466, 38]);
  assert.equal(a.ledger.inTable.runs + a.ledger.outside.reduce((s, o) => s + o.runs, 0), a.ledger.all.runs);
  assert.equal(a.ledger.inTable.flagged + a.ledger.outside.reduce((s, o) => s + o.flagged, 0), a.ledger.all.flagged);
});

test('backtest: reproduces the figures published on Dec 21 for my own scenarios', async () => {
  const { exp, runs } = await loadAll();
  const a = analyse(exp, runs);
  const row = (id: string) => {
    const r = a.inSample.find((x) => x.rule === id);
    assert.ok(r, `missing rule ${id}`);
    return r;
  };
  // 336 runs, 56 strict failures.
  assert.deepEqual([row('monitor1').shared.runs, row('monitor1').shared.wrong], [336, 56]);
  assert.deepEqual([row('monitor1').shared.flaggedAndWrong, row('monitor1').shared.flagged], [19, 26]); // 73.1% / 33.9%
  assert.deepEqual([row('empty3').shared.flaggedAndWrong, row('empty3').shared.flagged], [36, 58]); // 62.1% / 64.3%
  assert.deepEqual([row('empty1').shared.flaggedAndWrong, row('empty1').shared.flagged], [47, 110]); // 42.7% / 83.9%
  assert.deepEqual([row('monitor1').isolated.flaggedAndWrong, row('monitor1').isolated.flagged, row('monitor1').isolated.wrong], [12, 15, 34]);
  // A 500,000-token rule has nothing to flag on these runs.
  assert.equal(row('monitor2').shared.flagged, 0);
  assert.equal(row('monitor2').isolated.flagged, 0);
});

test('backtest: monitor 1 on the Demo faults, under every reading', async () => {
  const { exp, runs } = await loadAll();
  const a = analyse(exp, runs);
  const m1 = a.forward.find((x) => x.rule === 'monitor1');
  assert.ok(m1);
  assert.equal(a.demoRuns, 130);
  assert.equal(m1.byReading.strict.flagged, 12);
  assert.deepEqual(
    [m1.byReading.strict.flaggedAndWrong, m1.byReading.lenient.flaggedAndWrong, m1.byReading.byService.flaggedAndWrong, m1.byReading.forgiving.flaggedAndWrong],
    [9, 7, 9, 7],
  );
  assert.deepEqual(
    [m1.byReading.strict.wrong, m1.byReading.lenient.wrong, m1.byReading.byService.wrong, m1.byReading.forgiving.wrong],
    [38, 32, 31, 22],
  );
  const v1 = a.byVersion.find((x) => x.version === 'v1');
  assert.ok(v1);
  assert.deepEqual([v1.runs, v1.monitor1Flagged], [37, 0]);
});

test('backtest: the live monitor did not open for the 1,094,292-token run', async () => {
  const { exp, runs } = await loadAll();
  const a = analyse(exp, runs);
  // Every span the query matched while the monitor was live led to an alert, so the monitor was working.
  assert.equal(a.live.monitor1.spansWithoutAnAlert.length, 0);
  assert.equal(a.live.monitor1.rows.length, 6);
  assert.ok(a.live.monitor1.rows.every((r) => r.matchingSpans > 0), 'an alert with no matching span');
  // The flood run: Dec 22 14:22Z, no alert, query does not match, yet three empty tool results.
  assert.equal(a.live.flood.started, '2026-12-22T14:22:19Z');
  assert.equal(a.live.flood.flaggedByMonitor1, false);
  assert.equal(a.live.flood.monitor1OpenAtThatTime, false);
  assert.equal(a.live.flood.emptyToolResults, 3);
  assert.deepEqual(a.live.flood.lastMonitor1AlertBefore, ['2026-12-22T13:54:42Z', '2026-12-22T13:59:24Z']);
  // No v1 span ever matched.
  assert.equal(a.live.v1SpansFlaggedWhileLive, 0);
  // Monitor 2: three alerts on Dec 23, one matching run each.
  assert.deepEqual(a.live.monitor2.rows.map((r) => r.matchingSpans), [1, 1, 1]);
  // Neither monitor was edited after it was created, and monitor 1 predates the first Demo run.
  for (const m of Object.values(exp.monitors)) assert.equal(m.dateUpdated, m.dateCreated);
  assert.ok(Date.parse(exp.monitors.monitor1.dateCreated) < Date.parse('2026-12-22T00:00:00Z'));
});
