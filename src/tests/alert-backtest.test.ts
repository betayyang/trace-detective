import assert from 'node:assert/strict';
import test from 'node:test';
import { analyse, loadAll, normaliseService } from '../eval/alert-backtest.js';

test('service names are compared by service, not by spelling', () => {
  assert.equal(normaliseService('payment-service'), normaliseService('payment'));
  assert.equal(normaliseService('frauddetection'), normaliseService('fraud-detection'));
  assert.notEqual(normaliseService('kafka-consumer'), normaliseService('fraud-detection'));
  assert.notEqual(normaliseService('unparsed'), normaliseService('cart'));
});

test('backtest: every Sentry hit belongs to a scored run and agrees with the harness flag', async () => {
  const { exp, runs } = await loadAll();
  const a = analyse(exp, runs);
  assert.equal(a.reconciliation.length, 4);
  for (const r of a.reconciliation) {
    assert.deepEqual(r.monitor1HitsWithoutARun, [], `${r.environment}: monitor 1 hit without a scored run`);
    assert.deepEqual(r.monitor2HitsWithoutARun, [], `${r.environment}: monitor 2 hit without a scored run`);
    assert.equal(r.monitor1AgreesWithHarness, r.scoredRuns, `${r.environment}: monitor 1 vs harness flag`);
    assert.equal(r.monitor2AgreesWithHarness, r.scoredRuns, `${r.environment}: monitor 2 vs harness tokens`);
    assert.ok(r.emptyResultsHarness <= r.emptyResultsSentry, `${r.environment}: harness counts more empty results than Sentry`);
  }
});

test('backtest: reproduces the in-sample figures published on Dec 21', async () => {
  const { exp, runs } = await loadAll();
  const a = analyse(exp, runs);
  const row = (id: string) => {
    const r = a.inSample.find((x) => x.rule === id);
    assert.ok(r, `missing rule ${id}`);
    return r;
  };
  // Section 7 of the article: 336 runs, 56 strict failures.
  assert.deepEqual([row('monitor1').shared.runs, row('monitor1').shared.wrong], [336, 56]);
  assert.deepEqual([row('monitor1').shared.alertsOnWrong, row('monitor1').shared.alerts], [19, 26]); // 73.1% / 33.9%
  assert.deepEqual([row('empty3').shared.alertsOnWrong, row('empty3').shared.alerts], [36, 58]); // 62.1% / 64.3%
  assert.deepEqual([row('empty1').shared.alertsOnWrong, row('empty1').shared.alerts], [47, 110]); // 42.7% / 83.9%
  assert.deepEqual([row('monitor1').isolated.alertsOnWrong, row('monitor1').isolated.alerts, row('monitor1').isolated.wrong], [12, 15, 34]);
  // A 500,000-token rule cannot fire on these runs.
  assert.equal(row('monitor2').shared.alerts, 0);
  assert.equal(row('monitor2').isolated.alerts, 0);
});

test('backtest: monitor 1 on the Demo faults, under every reading', async () => {
  const { exp, runs } = await loadAll();
  const a = analyse(exp, runs);
  const m1 = a.forward.find((x) => x.rule === 'monitor1');
  assert.ok(m1);
  assert.equal(a.demoRuns, 130);
  assert.equal(m1.byReading.strict.alerts, 12);
  assert.deepEqual(
    [m1.byReading.strict.alertsOnWrong, m1.byReading.lenient.alertsOnWrong, m1.byReading.byService.alertsOnWrong, m1.byReading.forgiving.alertsOnWrong],
    [9, 7, 9, 7],
  );
  assert.deepEqual(
    [m1.byReading.strict.wrong, m1.byReading.lenient.wrong, m1.byReading.byService.wrong, m1.byReading.forgiving.wrong],
    [38, 32, 31, 22],
  );
  const v1 = a.byVersion.find((x) => x.version === 'v1');
  assert.ok(v1);
  assert.deepEqual([v1.runs, v1.monitor1Alerts], [37, 0]);
  // The 1,094,292-token run: monitor 2's query matches it, monitor 1's does not.
  const flood = a.monitor2Hits.find((h) => h.inputTokens === 1_094_292);
  assert.ok(flood);
  assert.equal(flood.monitor1AlsoFired, false);
});
