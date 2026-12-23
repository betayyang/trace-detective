# v3 retest on fresh OpenTelemetry Demo data: pre-registration

Written and committed before the fresh session was collected. v3 is frozen at this commit.
The first run (`PREREGISTRATION.md`, `RESULTS.md`) and the in-sample probe (`V3-PROBE.md`)
are not part of this test and none of their traces are reused.

## Question

v3 was designed after v2 failed on the Demo's Kafka faults. Does it find the root cause on a
new session of the same Demo, without getting worse anywhere else?

What this can and cannot show: the fault types are the same eight flags, so a pass means
"the fix holds on new samples of these faults", not "it generalises to unseen faults". Two
flags were never used when designing v3 (`intlShippingSlowdown`, `productCatalogFailure`:
neither produced a completed run before). They are the only untouched ones.

## Setup

- Same Demo (3.2.0, `compose.yaml` + `compose.full.yaml`), same importer, same model
  (`deepseek-v4-flash-0731`), whole session loaded, as before.
- Each flag is on for 150 s (`intlShippingSlowdown`: 300 s, because checkouts to non-US
  addresses are rare and the first run found one candidate), then off; 60 s gap.
- Changes from the first run, all made before collecting:
  - `paymentFailure` at 75% (50% gave two candidates).
  - `productCatalogFailure` is switched through its targeting rule, which is how the flag
    works; the first run only set the default and it never fired.
  - `kafkaConsumerDead` prompt: "appears to be missing" becomes "only happened about two
    minutes later". With the whole session loaded the order is consumed once the flag turns
    off, so "missing" was wrong.
  - `kafkaQueueProblems` picks skip the first order after the flag turns on: its backlog has
    not built up, so "minutes late" would not be true for it.
- Picks: first 3 matching traces starting at least 10 s after the flag went on (rules in
  `pick_traces_v3.py`). Fewer than 3 candidates: use what there is and say so.
- Accepted services (strict) are the first run's list. Lenient, reported separately:
  `checkout` also counts for `kafkaQueueProblems`.

## Runs

| Block | Picks | Variants | Repeats |
|---|---|---|---|
| Main | all 24 | v1, v3 | 1 |
| Main | 21 (not `kafkaQueueProblems`) | v2 | 1 |
| Flood | first `kafkaQueueProblems` pick | v2 | 1 |
| Repeats | 9 class B picks | v3 | 2 more |
| Repeats | 6 class B picks (not `kafkaQueueProblems`) | v2 | 2 more |
| Ablation | 9 class B picks | v3-no-lag, v3-no-rules | 1 |
| Matrix | the 17 sandbox scenarios | v2, v3 | 3 |

v2 runs on a `kafkaQueueProblems` trace once only. Its summary there was about 1 MB in the
first run, about a million input tokens per run, and it tripped the provider's per-minute
limit. The other two picks get the summary size measured without a model call.

## Gates

1. **Accuracy, like for like.** `kafkaConsumerDead`, 3 picks × 3 repeats, 9 runs per
   variant: v3 strict passes must exceed v2's.
2. **Accuracy, flood.** `kafkaQueueProblems`, 3 picks × 3 repeats: v3 strict passes at
   least 6 of 9.
3. **Tokens.** No v3 run above 200,000 input tokens. For every `kafkaQueueProblems` pick
   the v3 summary is smaller than the raw trace.
4. **No regression.**
   - Class A and A2 (15 picks, 1 run each): v3 strict passes at least v2's minus 1.
   - `intlShippingSlowdown` (9 runs each): v3 strict passes at least v2's minus 1.
   - Matrix (51 runs each, run the same day): v3 strict passes at least v2's minus 2.
5. **Alert.** A Sentry monitor on agent runs above 500,000 input tokens, created before
   the runs, opens an issue for the v2 flood run and for no v3 run.

The ablations have no gate. They are there to say whether the lag field or the prompt
rules carry the result.

The "minus 1" and "minus 2" margins, the 6 of 9, and the 200,000 and 500,000 thresholds
are my choices, made before seeing data.

## Amendment (same day, before collection started)

- Gate 5, made decidable. The monitor is scoped to environment `otel-demo-v3-retest` and
  evaluates per time window, not per run. So the v2 flood run goes last and alone, one
  attempt, after at least 65 s with no other run. Gate 5 is met if the monitor opened no
  issue during all other blocks and opens one for the flood run. Positive control before
  the runs: the monitor's query over the first run's environment returns only trace
  `b66ad822`.
- Budget. Between blocks the environment's total input tokens are read from Sentry, since
  failed attempts leave no token count in the result rows.
- Sentry arrival. After the first block the number of `invoke_agent` spans in Sentry must
  equal the number of rows, or the flood run does not start.
- Premise checks, no model call, reported and never used to re-pick: v2 and v3 summary
  bytes per pick; fraud-detection's minimum lag on the six Kafka picks (is "two minutes
  later" / "minutes late" true for that order); whether the slow span on
  `intlShippingSlowdown` picks is in shipping.
- Matrix block: default mode, the one the published 357-run matrix used (one sandbox reset
  per repeat, shared store), Sentry environment `otel-demo-v3-matrix`, output outside
  `docs/eval-matrix/`.
- This file's commit time is local only; the branch has not been pushed.

## Stop rules

- Any run not listed above that uses more than 500,000 input tokens: stop and report.
- Total input tokens above 9 million (about $4 at list price): stop and report.

## Reporting

Every run is reported: variant, pick, repeat, named service, input tokens, tool calls,
Sentry trace id (environment `otel-demo-v3-retest`). Gates are reported met or not met as
they come out. Known and unchanged in v3: `query_service_logs` has no time filter, so an
answer can cite a log line from another fault window; such answers are counted by the
service they name and listed.

## Amendment 2 (2026-12-23, after the halt)

Written after seeing: the matrix block (v2 44/51, v3 45/51), block 1 (v3 22/22) and 17 v1
rows. No v2 row, no repeat and no ablation existed when this was written. The halt is
described in `retest/HALT-2026-12-23.md`.

Decision by the repository owner: run every block that has not run, including the five
v1 picks that are left. What changes:

- Order: (1) v2 main, v3 repeats, v2 repeats, ablations; (2) the v2 flood run; (3) the
  five v1 picks. The gate blocks go first so a provider stall after a large run cannot
  touch them. This replaces "the flood run goes last".
- v1 on class B picks is now a listed exception to the 500,000-token stop rule. The rule
  still applies to every v2 (except the flood run), v3 and ablation run, and is now
  checked by the script after each block instead of by hand.
- Token cap raised from 9 million to 12 million input tokens, counted over both Sentry
  environments (retest and matrix). 4,037,987 were used when this was written. If the cap
  is reached, the v1 picks still missing stay missing and are reported as such.
- Gate 5 as amended before could not be met: the monitor fired twice on v1. It is now:
  the monitor opens no issue during step (1), and opens one after the flood run. The two
  v1 firings are reported as unplanned.
- v1 picks run one per process, at least 5 minutes apart, to stay under the provider's
  per-minute limit. No change to the agent, prompts, tools or scoring.
- v1 is reported two ways: strict as registered, and by service with name forms
  normalised (`payment-service`, `frauddetection`, `cart-service`), the second marked
  post hoc. No gate uses v1.
