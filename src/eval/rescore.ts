import fs from 'node:fs/promises';
import path from 'node:path';
import { inferSuspectedService } from '../agent/detective.js';
import { getScenarioGroundTruth } from '../otel-sandbox/scenarios.js';
import type { EvalCaseResult, EvalReport, WaterfallPayload } from '../shared/types.js';
import { scoreTurn } from './run-eval.js';

const DOCS_DIR = path.resolve(process.cwd(), 'docs');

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
    '| Scenario | Class | Expected | v1 | v1 Culprit | v1 In Tok | v2 | v2 Culprit | v2 In Tok |',
    '| :--- | :--- | :--- | :---: | :--- | ---: | :---: | :--- | ---: |',
  ];

  for (const c of report.cases) {
    const v1Culprits = c.v1.turns.map((t) => t.response.suspectedService).join(' → ');
    const v2Culprits = c.v2.turns.map((t) => t.response.suspectedService).join(' → ');
    lines.push(
      `| ${c.scenarioId} | ${c.failureClass} | \`${c.expectedService}\` | ${c.v1.passed ? 'PASS' : 'FAIL'} | \`${v1Culprits}\` | ${c.v1.totalInputTokens} | ${c.v2.passed ? 'PASS' : 'FAIL'} | \`${v2Culprits}\` | ${c.v2.totalInputTokens} |`,
    );
  }
  lines.push('');
  return lines.join('\n');
}

function rescoreCases<T extends EvalCaseResult>(cases: T[]): T[] {
  return cases.map((c) => {
    const gt = getScenarioGroundTruth(c.scenarioId);
    if (!gt) {
      throw new Error(`Missing ground truth for scenario: ${c.scenarioId}`);
    }
    const rescoreMode = (modeData: EvalCaseResult['v1']) => {
      const turns = modeData.turns.map((t) => {
        const updatedResponse = {
          ...t.response,
          suspectedService: inferSuspectedService(t.response.answer),
        };
        const scored = scoreTurn(t.turnIndex, updatedResponse, gt);
        return {
          ...t,
          response: updatedResponse,
          passed: scored.passed,
          notes: scored.notes,
        };
      });
      return {
        ...modeData,
        turns,
        passed: turns.every((t) => t.passed),
        accuracyScore: Number((turns.filter((t) => t.passed).length / Math.max(1, turns.length)).toFixed(2)),
      };
    };

    return {
      ...c,
      v1: rescoreMode(c.v1),
      v2: rescoreMode(c.v2),
    };
  });
}

async function main(): Promise<void> {
  const evalPath = path.join(DOCS_DIR, 'eval-results.json');
  const replayPath = path.join(DOCS_DIR, 'replay-data.json');

  const evalData = JSON.parse(await fs.readFile(evalPath, 'utf8')) as EvalReport;
  const replayData = JSON.parse(await fs.readFile(replayPath, 'utf8')) as EvalReport & {
    cases: Array<EvalCaseResult & { waterfall?: WaterfallPayload }>;
  };

  const cases = rescoreCases(evalData.cases);
  const replayCases = rescoreCases(replayData.cases);
  const total = cases.length;
  const v1Passed = cases.filter((c) => c.v1.passed).length;
  const v2Passed = cases.filter((c) => c.v2.passed).length;

  const updatedEval: EvalReport = {
    ...evalData,
    cases,
    summary: {
      v1: {
        ...evalData.summary.v1,
        passed: v1Passed,
        accuracyPct: Number(((v1Passed / Math.max(1, total)) * 100).toFixed(1)),
      },
      v2: {
        ...evalData.summary.v2,
        passed: v2Passed,
        accuracyPct: Number(((v2Passed / Math.max(1, total)) * 100).toFixed(1)),
      },
    },
  };

  const updatedReplay = {
    ...updatedEval,
    cases: replayCases,
  };

  await fs.writeFile(evalPath, JSON.stringify(updatedEval, null, 2), 'utf8');
  await fs.writeFile(replayPath, JSON.stringify(updatedReplay, null, 2), 'utf8');
  await fs.writeFile(path.join(DOCS_DIR, 'eval-summary.md'), buildMarkdownSummary(updatedEval), 'utf8');

  console.log(`Rescored ${total} scenarios (zero LLM calls):`);
  console.log(`  v1: ${v1Passed}/${total} (${updatedEval.summary.v1.accuracyPct}%)`);
  console.log(`  v2: ${v2Passed}/${total} (${updatedEval.summary.v2.accuracyPct}%)`);
  for (const c of cases) {
    if (!c.v1.passed || !c.v2.passed) {
      console.log(
        `  - ${c.scenarioId}: v1=${c.v1.passed ? 'PASS' : 'FAIL'} (${c.v1.turns.map((t) => t.notes.join('; ')).join(' | ')}) | v2=${c.v2.passed ? 'PASS' : 'FAIL'}`,
      );
    }
  }
}

main().catch((err) => {
  console.error('❌ rescore failed:', err);
  process.exit(1);
});
