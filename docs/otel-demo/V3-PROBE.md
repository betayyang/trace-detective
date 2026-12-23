# v3 probe on the Kafka traces (exploratory, in-sample)

Written and committed before any v3 model run. This is not a held-out test: v3 was designed
after looking at these six traces. It answers one question: is a fresh-data experiment worth
running?

## What happened in the frozen run (2026-12-22)

One v2 run on `kafkaQueueProblems` (Sentry trace `b66ad822e9dc496599e0309a0cf9b906`) used
1,094,292 input tokens in 10.8 s. The cause was v2's own `get_trace_summary`:

- The flag makes checkout publish 3,000 extra messages under the same span context. Two
  consumers each link back to that one publish span: 6,002 span links.
- The integrity audit listed every linked consumer, twice (once as `linkedAsyncConsumers`,
  once inside the warning text). The summary was 1,014,341 bytes; the raw trace is 131,135.
- In Sentry: chat 1 had 1,212 input tokens, then a 30 ms `execute_tool get_trace_summary`
  span, then chat 2 had 363,897. The context was resent on two more calls.
- The run's status was `ok`. The alert (guard tripped or step cap) did not fire.
- 11 s later the provider's per-minute token limit kicked in: 12 agent runs failed with
  HTTP 429 in 17 s. Sentry holds 11 of them; the runner exited without flushing, so the last
  one was lost (fixed in `run-probe.ts` after this probe).

## What v3 changes

v1 and v2 are untouched (features default off; v2's summary and completeness output for all
18 picks is byte-identical before and after, see `v3-step1-sizes.json`).

| Switch | Effect |
|---|---|
| `asyncFanoutSummary` | Linked consumers are reported per service as a count plus two sample trace ids, in `integrity.asyncConsumers` and in the warning text. |
| `asyncConsumerLag` | Adds min / median / max ms from the publish span to the consumer spans that link to it. Measured on the linking span, not the consumer trace's root. |
| `toolResultCapBytes` (64 KB) | Any larger tool result has its largest array shortened and gets a `_truncated` note. Still valid JSON. |
| Prompt | v2's protocol plus rule 6 (how to read `asyncConsumers`) and rule 7 (ignore evidence far from the trace in time). |

The 64 KB cap and the wording of rules 6 and 7 are my choices, not tuned.

## Step 1 (no model call): done

| Trace | Raw | v2 summary | v3 summary | v3 `asyncConsumers` |
|---|---|---|---|---|
| kafkaQueueProblems 9eaadb14 | 131,135 | 1,014,341 | 24,611 | accounting ×3001, lag 0 / 1,769 / 2,765 ms; fraud-detection ×3001, lag 8 / 138,411 / 138,482 ms |
| kafkaQueueProblems 3f548703 | 243,134 | 1,034,156 | 44,438 | accounting ×3001, lag 7 / 7,435 / 27,132; fraud-detection ×3001, lag 119,211 / 119,321 / 119,392 |
| kafkaQueueProblems 83ae2c7c | 126,472 | 922,028 | 24,118 | accounting ×3001, lag 8,082 / 14,498 / 38,100; fraud-detection ×2461, lag 100,336 / 100,382 / 100,417 |
| kafkaConsumerDead 5f04a097 | 126,234 | 23,446 | 23,632 | accounting ×1, lag 0; fraud-detection ×1, lag 140,977 |
| kafkaConsumerDead 06067d4d | 126,266 | 23,402 | 23,588 | accounting ×1, lag 0; fraud-detection ×1, lag 126,092 |
| kafkaConsumerDead e5a0e33e | 184,674 | 33,545 | 33,731 | accounting ×1, lag 0; fraud-detection ×1, lag 124,554 |

- The fraud-detection lags match an independent script over the raw OTLP file (141.0, 126.1,
  124.6, 119.2, 100.3 s).
- On the 12 other picks the v3 summary is within 200 bytes of v2's. Healthy orders show
  fraud-detection ×1 with a lag of 3–11 ms.

## Step 2: rules fixed before running

- Runs: v3 on the 6 Kafka picks, once each. Prompts unchanged from the pre-registration,
  including "missing" for `kafkaConsumerDead`, which the data shows is really "late".
- v1 is run on the two `kafkaQueueProblems` traces that hit 429 last time, to complete its
  baseline. v2 is not rerun on them: their summaries are 1.03 MB and 0.92 MB, so each run
  would cost about a million tokens and trip the limit again.
- Strict score: the pre-registered accepted list (`fraud-detection` for both flags).
- Lenient score: `checkout` also counts for `kafkaQueueProblems`, because the flag makes
  checkout publish the 3,000 extra messages. Reported separately.
- Token bar: no v3 run above 200,000 input tokens.
- Accuracy bar (baseline: v1 0/4, v2 0/4 strict): strict 3/6 or more means a fresh-data
  experiment is worth running; 1/6 or less means stop; 2/6 is left to a human call.
- Output goes to `results-v3.json`; Sentry environment `otel-demo-v3-probe`.
- A 429 waits 65 s before the retry (the two quick retries are how 12 runs died in 17 s).

Whatever the outcome, n = 6 single shots on in-sample traces: the token numbers are solid,
the accuracy is a direction only.

## Step 2 result (2026-12-23)

Strict score, input tokens per run. v1 and v2 numbers for the first four traces are from the
frozen run (`results.json`); the two v1 runs marked * were made today.

| Trace | v1 | v2 | v3 |
|---|---|---|---|
| kafkaConsumerDead 5f04a097 | accounting, 252,596 | accounting, 69,448 | **fraud-detection**, 29,430 |
| kafkaConsumerDead 06067d4d | accounting, 369,670 | accounting, 73,023 | **fraud-detection**, 35,392 |
| kafkaConsumerDead e5a0e33e | kafka-consumer, 141,945 | accounting, 91,785 | **fraud-detection**, 39,326 |
| kafkaQueueProblems 9eaadb14 | checkout, 49,644 | accounting, 1,094,292 | **fraud-detection**, 25,208 |
| kafkaQueueProblems 3f548703 | checkout, 89,568 * | not run (summary 1.03 MB) | **fraud-detection**, 37,582 |
| kafkaQueueProblems 83ae2c7c | checkout, 48,971 * | not run (summary 0.92 MB) | **fraud-detection**, 39,403 |

- Strict: v1 0/6, v2 0/4, v3 6/6. Lenient (checkout counts for `kafkaQueueProblems`): v1 3/6,
  v2 0/4, v3 6/6.
- Token bar met: the largest v3 run used 39,403 input tokens. v3 total: 206,341 in, 5,387 out.
- Both bars pass. By the rule above, a fresh-data experiment is worth running.

What the answers show, beyond the score:

- All six cite the lag contrast between the two consumers of the same publish span, which is
  the new audit field.
- One `kafkaConsumerDead` answer (06067d4d) names the right service with the wrong mechanism:
  it cites the "sleeping 3000ms" WARN lines, which belong to the `kafkaQueueProblems` window
  three minutes later. `query_service_logs` returns the last 50 matching lines of the whole
  session and has no time filter, so prompt rule 7 alone did not stop this.
- Only one of the three `kafkaQueueProblems` answers mentions the 3,001 consumer spans per
  service. The flood from checkout is in the summary but mostly goes unremarked.
- The 64 KB result cap never fired in these runs. On `kafkaQueueProblems` the saving comes
  from the aggregation (summary 1 MB to 24–44 KB). On `kafkaConsumerDead` the summary size is
  unchanged; v3 uses fewer tokens there because it makes 4–5 tool calls where v2 made 11–12.
- The accuracy comes from the lag field and prompt rule 6, not from the cap or the fan-out
  count. Field and prompt shipped together, so this probe cannot say which of the two did it.
- With two consumers, both lags printed and a rule that says to suspect the slower one, 6/6
  is close to the expected outcome of a fix designed on these traces.
- 9eaadb14: fraud-detection's minimum lag is 8 ms, so one copy of that order was handled on
  time. The 138 s median describes the 3,000 flood copies. "Minutes late" in the prompt is
  not established for this pick, like "missing" for `kafkaConsumerDead`.
- 83ae2c7c: the answer calls accounting's 8–38 s lag normal. That lag is the flood's effect.
- One run tripped the empty-result guard (three empty log queries) and still answered.

Sentry (environment `otel-demo-v3-probe`): 6 of the 8 runs arrived. The last run of each
process (83ae2c7c, v3 and v1) was lost to the same missing flush.

Not tested here: v3 with the model on the other 12 picks and on the original matrix
scenarios (step 1 only shows its summaries barely differ from v2's); a token-based Sentry
alert; a time filter on `query_service_logs`; field versus prompt.

Limits: in-sample, six single shots, same model. Cost at list price: about $0.16
(v3 $0.10, the two v1 baselines $0.06).
