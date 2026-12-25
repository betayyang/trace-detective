# Every Tool Returned 200 OK. My OpenTelemetry Agent Still Guessed 25 Times and Gave Up.

> The long version of the [DEV post](https://dev.to/betayyang/every-tool-returned-200-ok-my-opentelemetry-agent-still-guessed-25-times-and-gave-up-1eb0), as it read on Dec 24, 2026. It keeps what the post now only summarises: the leave-one-out ablation table, the held-out split, the H4 walkthrough, the full retest table and every footnote. The alert backtest is in [`docs/alert-backtest/RESULTS.md`](alert-backtest/RESULTS.md).

*This is a submission for the [Sentry Agent Tracing Challenge](https://dev.to/challenges/sentry-2026-12-02)*

My OpenTelemetry diagnosis agent fired **25 consecutive `query_service_logs` calls**, burned **35,717 input tokens** in **13.5 seconds**, hit the step cap and gave up. Every tool returned **HTTP 200 OK**. Sentry's Tool Errors chart was empty, and the trace said **`Issues: 0`**.

![The start of that run in Sentry's Conversations view: 8 LLM calls, Errors 0, and query_service_logs rows of 21 B each](https://raw.githubusercontent.com/betayyang/trace-detective/otel-demo-v3/docs/screenshots/sentry-2026-12-23/11-conversation-v1-dec20-top.png)

*The start of that run in Sentry's Conversations view: `Errors 0`, and row after row of 21 B, the size of `{"count":0,"logs":[]}`. The full timeline is in section 1.*

That run is where this entry starts. I made the silence visible in Sentry: span attributes on every tool call, and two metric monitors that have each opened an Issue (one on a test I staged, one on runs I hadn't planned). Then I fixed the agent and measured the fix instead of asserting it: **357 traced runs**, 7 agent variants × 17 scenarios × 3 repeats, all on the same model. On the 12 core scenarios, strictly scored diagnoses went from 16/36 (`v1`) to 33/36 (`v2`), and input tokens per run fell 75%.

*Added Dec 24.* On Dec 22–23 I ran the same agent on faults I didn't write: the fault flags built into the OpenTelemetry Demo. On the two Kafka faults, where the request trace looks clean, `v2` got 0 of 4, and one of those runs burned **1,094,292 input tokens** because its own summary tool returned 1 MB. One more `200 OK`, too big this time instead of empty. [Section 9](#9-faults-i-didnt-write-the-opentelemetry-demo) has the trace, the fix, the monitor that now catches a run like that, and a retest on fresh data.

## TL;DR

- **The failure.** A tool call that returns `200 OK` and nothing useful: empty (25 blind log queries) or far too big (a 1 MB "summary", 1.09M input tokens). `Issues: 0` both times.
- **Made visible in Sentry.** `tool.result_count` and `tool.result_bytes` on every `gen_ai.execute_tool` span, one `gen_ai.agent.name` per variant, and two metric monitors. A span with status `error` opens no Issue by itself; a monitor does. Both monitors have opened one: `TRACE-DETECTIVE-1` on a test I staged, `TRACE-DETECTIVE-2` on runs I hadn't planned.
- **The agent's input is OpenTelemetry traces.** Sentry traces the diagnoser in a separate process that never shares a `TracerProvider` with the services it diagnoses. The agent reads a trace's shape too: unexplained time gaps and producers with no consumer. Without that audit, accuracy on dropped-span scenarios falls from 9/9 to 5/9.
- **Fixed, with numbers.** Same model, 12 core scenarios × 3 repeats: strict accuracy **16/36 → 33/36**, input tokens per run **20,737 → 5,150 (−75%)**, p50 latency **8.8 s → 5.3 s**.
- **Checked.** Each of the five fixes is removed in turn; two don't measurably move accuracy. Runs with 3+ empty tool results were wrong **62%** of the time, against **4%** with none (one disputed scenario excluded).
- **Where it loses.** Level with v1 on the three independent held-out scenarios, 0/3 on held-out H4, and 0/4 on the Demo's two Kafka faults. A fix designed after that failure (`v3`) then went 18/18 on a fresh sample of the same faults, against 1/10 for v2, under pass rules committed before collection and amended once during it ([section 9](#9-faults-i-didnt-write-the-opentelemetry-demo)).

---

## What I Built

**TraceDetective** is a root-cause diagnosis agent that reads OpenTelemetry traces. It runs on an open-weight model (`deepseek-v4-flash-0731`, served through Alibaba Cloud Model Studio) and is instrumented end to end with **Sentry Agent Tracing** (`@sentry/node` v11.28.0).

Two isolated Node.js processes keep their OpenTelemetry `TracerProvider` instances from colliding:

```text
┌────────────────────────────────────┐      ┌──────────────────────────────────────────┐
│  otel-sandbox (:4100)              │      │  agent-server (:4200)                    │
│  Pure @opentelemetry/sdk-trace-node│◄────►│  @sentry/node v11 (--import preload)     │
│  NO Sentry SDK loaded              │ HTTP │  v1, v2 and 5 leave-one-out variants     │
│                                    │      │  deepseek-v4-flash-0731 + ToolLoopGuard  │
│  Simulated microservices           │      │  + Sentry.setConversationId()            │
│  → In-memory OTLP store + logs     │      │  → Exports spans to Sentry Cloud         │
└────────────────────────────────────┘      └──────────────────────────────────────────┘
```

**12 core scenarios** in four classes, unchanged from the first version of this post, which reported a single run of each (6/12 → 12/12):

- **A · Dropped spans (3):** a tail-sampling blind spot. The failing downstream span (`payment-service`, `fraud-service`, `tax-service`) was dropped. The parent span names no peer, and the downstream logger writes no `traceId`, so only an unexplained 320–460 ms gap is left.
- **B · Broken async `traceparent` (3):** the HTTP request returns `200 OK`. The queue consumer starts an orphan trace that is linked to the request only by `order.id`.
- **C · Multi-turn trace switching (3):** two verbose traces investigated in one conversation.
- **D · Healthy controls (3):** a clean checkout, an expected `400` for an expired coupon, and a cache miss that fell back cleanly.

**5 held-out scenarios**, committed after the agent and detector were frozen (freeze `20044aa`, held-out set `a9b35fe`):

| | Scenario | Independent? |
| :--- | :--- | :--- |
| H1 | A healthy request whose `recommendation-service` span was sampled away. The right answer is "nothing failed". | yes |
| H2 | `ledger-worker` consumes in a new trace with a span link back. The accounting API rejects the entry with `422`. | no [1] |
| H3 | `order-service` spends 430 ms rendering a PDF in-process and fails its own budget. The gap is not a missing span. | yes |
| H4 | `refund-worker` consumes in a fresh trace with no link and no `order.id`. Only `messaging.message.id` ties the two traces. | no [1] |
| H5 | `payment-service`'s server span was dropped. Its client call survived with a `504` and a dangling parent. | yes |

[1] H2 and H4 exercise detector features that were designed with them in mind before the freeze, so they are not independent probes. After the freeze, only the answer parser used for scoring and the eval harness changed. The agent and detector code did not.

**7 variants:** `v1` (before), `v2` (after), and five knock-outs that each remove one v2 change: `v2-no-integrity`, `v2-no-correlation`, `v2-no-protocol`, `v2-no-compaction`, `v2-no-guard`.

## Demo

- **Interactive replay (GitHub Pages, no API keys needed):** https://betayyang.github.io/trace-detective/
  Pick a run (shared store, isolated store, or the original Dec 20 run), pick a repeat, and put any two of that run's variants side by side.

![TraceDetective interactive replay comparing two variants (first version of the UI)](https://dev-to-uploads.s3.us-east-2.amazonaws.com/uploads/articles/s5jnb914pb5z532irhvl.png)

## Code

https://github.com/betayyang/trace-detective

No Docker, Kafka or Jaeger required. It runs locally:

```bash
npm install
cp .env.example .env   # add SENTRY_DSN + an OpenAI-compatible API key
npm run dev            # starts otel-sandbox (:4100) + agent-server (:4200)
npm run eval           # quick run: 12 core scenarios on v1 and v2
npm run eval:matrix -- --suite all --repeats 3   # 7 variants × 17 scenarios × 3 repeats
npm run eval:matrix -- --suite all --repeats 3 --variants v1,v2,v2-no-correlation --reset-per-scenario   # store-isolation check
```

Every matrix run writes `summary.md` and `results.json` to `docs/eval-matrix/<timestamp>/`. Both runs quoted here are committed.

Section 9 is the one part that needs Docker, because it replays telemetry from the OpenTelemetry Demo. Its importer, `v3`, scripts, pre-registrations and results are on [branch `otel-demo-v3`](https://github.com/betayyang/trace-detective/tree/otel-demo-v3/docs/otel-demo). `main` is untouched, and on the branch `v1` and `v2` behave as before.

## How I Traced My Agent with Sentry

`@sentry/node` v11 is initialized in a preload script (`src/agent/instrument.ts`) that loads before Express and the OpenAI SDK:

```ts
import 'dotenv/config';
import * as Sentry from '@sentry/node';

Sentry.init({
  dsn: process.env.SENTRY_DSN,
  environment: process.env.SENTRY_ENVIRONMENT || 'local-dev',
  release: 'trace-detective@1.0.0',
  tracesSampleRate: 1.0,
  dataCollection: {
    genAI: { inputs: true, outputs: true },
  },
});
```

Each turn runs inside `Sentry.withIsolationScope()`; the handler calls `Sentry.setConversationId(sessionId)` and opens a parent `gen_ai.invoke_agent` span.

Three choices made the traces comparable and queryable:

1. **Model and tool spans are siblings.** Each `openai.chat.completions.create()` call (auto-instrumented as `gen_ai.chat`) finishes before any tool runs. Tools run in manual `gen_ai.execute_tool` spans, so model latency never absorbs tool latency.
2. **One `gen_ai.agent.name` per variant.** Seven names (`TraceDetective-v1` … `TraceDetective-v2-no-guard`) let Explore group any metric by variant.
3. **Failure signals are span attributes, not log lines:**
   - `tool.result_count`, `tool.result_empty` and `tool.result_bytes` on every `gen_ai.execute_tool` span;
   - `guardrail.empty_tool_loop_tripped` on `invoke_agent` when the loop guard blocks a call;
   - `trace_detective.max_steps_exceeded` when the step cap ends a run. v2 also sets the span status to `error`. v1 keeps the old silent `ok` on purpose, behind a feature flag, so the before/after stays honest.

The matrix runs went to their own Sentry environment (`eval-matrix`), so nothing mixes with dev traffic.

## What the Traces Showed

### 1. The first run: 25 guesses, zero errors (Dec 20)

On `broken-async-inventory-deadlock`, the request trace was entirely green. The failing `inventory-worker` ran in an orphan trace that was linked to the request only by `order.id`. v1 could filter logs only by service and trace ID. Every guess returned `200 OK`. 18 of the 25 came back `{"count":0,"logs":[]}`; the other 7 found one row each, either `order-service`'s own `Enqueued order.created … (HTTP 200 returned to client)` or an `api-gateway` 504 from a different order. None of them mentioned `inventory-worker`. The run: **26 tool calls, 25 of them log queries, 35,717 input tokens, 13.50 s, 69 spans, `Issues: 0`**, and the answer `unknown`.

`Tool Errors: No data to plot.` An empty `200 OK` is invisible to default error monitoring.

![Sentry AI Agents Tool Details: query_service_logs called 90 times, no tool errors](https://dev-to-uploads.s3.us-east-2.amazonaws.com/uploads/articles/wt1cadjf9kd9r21o4r44.png)

![Sentry Conversations timeline of the Dec 20 v1 run: 8 LLM calls, 26 tool calls, Errors 0](https://raw.githubusercontent.com/betayyang/trace-detective/main/docs/screenshots/sentry-2026-12-21/07-conversation-v1-dec20-25-guesses.png)

*The whole run in Sentry's Conversations view: 8 LLM calls, 37K tokens in total (35,717 of them input), 13.50 s, `Errors 0`. Eighteen `query_service_logs` rows are 21 B, the exact size of `{"count":0,"logs":[]}`; this run predates `tool.result_count`, so byte size is the only empty-result signal on these spans.*

### 2. The five changes in v2

| Change | What it does | Knock-out |
| :--- | :--- | :--- |
| **Integrity audit** | `get_trace_summary` strips K8s and SDK noise and adds `isComplete`, `unexplainedGapMs`, `gapParentService` and `brokenAsyncOrderIds`, computed from span topology | `v2-no-integrity` |
| **Correlation tools** | `find_related_traces("order.id", …)`, `order_id` and `level` log filters, `get_span_detail` | `v2-no-correlation` |
| **Diagnosis protocol** | A branching prompt with early stop: one tool call on a complete, healthy trace | `v2-no-protocol` |
| **Turn compaction** | Earlier turns' tool output collapses to one-line digests, and each turn is tagged `[ACTIVE_TRACE_ID=…]` | `v2-no-compaction` |
| **ToolLoopGuard** | Blocks repeated `(tool, args)` calls and trips after 3 empty results in a row | `v2-no-guard` |

The integrity and correlation knock-outs keep v2's prompt, which still asks for the missing field or tool. They measure "v2 with that piece missing", not the piece's isolated value.

### 3. v1 vs v2, three repeats

Main run: shared store (all 17 scenarios' traces sit in one sandbox store), 3 repeats, commit `bf91583`.

| Metric | v1 | v2 |
| :--- | ---: | ---: |
| Strict accuracy, core (36 runs) | 16/36 (44%) | **33/36 (92%)** |
| Lenient accuracy, core | 17/36 (47%) | 36/36 (100%) |
| Strict accuracy, held-out (15 runs) | 9/15 (60%) | 12/15 (80%) |
| Avg input tokens per run, core | 20,737 | **5,150 (−75%)** |
| Avg input tokens per run, held-out | 11,075 | 6,777 (−39%) |
| Avg tool calls per run, core | 7.6 | 2.1 |
| p50 / p95 latency, core | 8.8 s / 15.3 s | 5.3 s / 8.1 s |
| Step-cap hits (51 runs) | 5 | 0 |
| Cost per run at list price (51 runs) [2] | $0.0045 | $0.0016 (−63%) |

[2] Token counts come from Sentry's `gen_ai.chat` spans and match my local logs exactly. They are priced at Alibaba Model Studio's published Singapore rate for `deepseek-v4-flash-0731` in peak hours, when this run took place: $0.44 per 1M input tokens, $1.32 per 1M output tokens, and cache hits at 10% of the input price. This is list price, not my bill. Over the same 51 runs, cost falls less than input tokens (−63% vs −69%): about 70% of input tokens were cheap cache hits, so output, priced at three times input and down only 43%, is a large share of the bill.

**Strict vs lenient.**
- *Lenient* was the scoring in the first post: the answer only has to name the right service somewhere.
- *Strict* parses the `Suspected root cause service:` line, and that line must be correct.
- On failure scenarios, both also require the scenario's diagnostic keywords (for example `429` or `timeout`), matched literally.

All three of v2's strict misses on the core suite are the same scenario: turn 2 of the HMAC case. There v2 names `client`, the external webhook sender, as the cause of an invalid HMAC signature, and the rubric expects `payment-service`. I think v2's reading is defensible. It still counts as a miss.

**Store-isolation check** (commit `e521a08`: the sandbox holds only the scenario being diagnosed). Strict core is v1 17/36 vs v2 33/36, held-out 10/15 vs 12/15, and tokens fall by 73%. The two setups can bias results in different ways, so I show them side by side and never pool them.

**v2 is not cheaper everywhere.** On H1 it spends 7,157 tokens against v1's 3,645, because it investigates the sampling gap before concluding that nothing failed. On the `400` control the two are equal.

![Explore, grouped by gen_ai.agent.name: average input tokens and p50 latency per agent turn](https://raw.githubusercontent.com/betayyang/trace-detective/main/docs/screenshots/sentry-2026-12-21/01-explore-variants-tokens-latency.png)

*Explore, 08:15–09:15 UTC, one aborted dry-run trace excluded. These are per turn (one `invoke_agent` span each), not per run: v1 averages 15K input tokens per turn, v2 4.7K.*

![Sentry AI Agents overview, filtered to TraceDetective-v1 (top) and TraceDetective-v2 (bottom)](https://raw.githubusercontent.com/betayyang/trace-detective/main/docs/screenshots/sentry-2026-12-21/06-agents-overview-v1-vs-v2.png)

*AI Agents overview, `eval-matrix`, 08:21–09:15 UTC. Each variant ran 60 agent turns (51 runs plus the 9 second turns of the multi-turn scenarios); v1 made 359 tool calls, 298 of them `query_service_logs`, and v2 made 125.*

### 4. Which fix mattered: leave-one-out ablation

Shared store, strict scoring, 3 repeats per cell:

| Variant | Core (36) | Held-out (15) | Class A: dropped span (9) | Class B: broken async (9) | Input tokens per run, core | Tool calls per run, core | p95, core |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| v2 | 33 | 12 | 9 | 9 | 5,150 | 2.1 | 8.1 s |
| −integrity | 29 | 11 | **5** | 9 | 4,785 | 1.8 | 8.6 s |
| −correlation [3] | 29 | 14 [3] | 8 | **6** | 5,554 | 2.7 | 12.3 s |
| −protocol | 30 [4] | 13 | **5** [4] | 9 | **8,837** | **5.8** | **15.1 s** |
| −compaction | 32 | 12 | 9 | 9 | 5,713 | 2.2 | 7.8 s |
| −guard | 33 | 11 | 9 | 9 | 5,431 | 2.2 | 7.7 s |

- **Integrity audit and protocol do the diagnostic work on dropped spans.** Remove the audit and class A falls from 9/9 to 5/9; remove the protocol and it falls to 6/9, once the scoring miss [4] is counted. Every genuine miss blames the parent `order-service` again.
- **Protocol is the main cost lever.** Without it, tokens rise 72%, tool calls almost triple, and p95 nearly doubles.
- **Correlation carries broken-async**: 9/9 → 6/9 in the shared run and 3/9 in the isolated run. That drop happens even though a leak helps this variant [3].
- **Compaction and guard don't measurably move accuracy.** Compaction cuts multi-turn tokens by about 17% (8,890 → 7,401). Without the guard, v2 gets one H4 run right (1/3 vs 0/3). That run needed 9 tool calls, and the guard would have stopped it at call 6. It also drops to 1/3 on H1, but that is not the guard: the guard never fires on H1 (no repeated calls, at most two empty results in a row), so the same code path scored 3/3 in one variant and 1/3 in the other. That is run-to-run noise, and a reminder of how far n = 3 can swing.

[3] **Known leak.** With correlation removed, `query_service_logs` silently ignores the `order_id` and `level` filters that the v2 prompt still asks for, and returns unfiltered logs. That gives the model extra evidence, so this row overstates the variant. Treat its 14/15 held-out score as an artifact.

[4] **One scoring false negative.** On `missing-span-payment-timeout`, one −protocol run named `payment-service` correctly but wrote "timed out", and the rubric matches the keyword `timeout` literally. Counted as a pass, −protocol is 31/36 on core and 6/9 on class A. I left the scorer and the recorded numbers unchanged.

### 5. Held-out, split by independence

| | v1 (shared / isolated) | v2 (shared / isolated) |
| :--- | :---: | :---: |
| H1, H3, H5 (independent) | 9/9 · 8/9 | 9/9 · 9/9 |
| H2 (co-designed) | 0/3 · 0/3 | 3/3 · 3/3 |
| H4 (co-designed) | 0/3 · 2/3 | 0/3 · 0/3 |

On the independent probes, v2 doesn't overfit, but it doesn't beat v1 either. In the shared run, its whole held-out lead comes from H2, a scenario designed alongside the detector. The honest claim is "v2 didn't break the independent probes", not "v2 generalizes better".

*Update (Dec 24): section 9 puts that claim to an outside test.*

### 6. Where v2 loses: H4

H4's consumer trace carries only `messaging.message.id`: no `order.id` and no span link. Here is v2's tool sequence in run 1:

```text
get_trace_summary      → incomplete: producer refund.requested has no consumer
find_related_traces    attr_key=order.id      → only the original trace
query_service_logs     order_id, level=ERROR  → 0
query_service_logs     order_id               → 0
query_service_logs     service=refund-service → 0
query_service_logs     → blocked by ToolLoopGuard
```

v2's answer even quotes the message ID (`msg_7ad00563d654`). It never searches by it, and it concludes with confidence that the message "was never consumed", blaming `refund-service`. The protocol that makes v2 fast on known shapes also keys it to `order.id`. `v2-no-protocol` explores freely and finds the orphan trace in 3 of 3 runs.

The trace shows the failure honestly: 11.31 s, 21 spans, **`Issues: 0`**, and the guard attribute set.

![H4, v2, run 1: a wrong answer with Issues 0](https://raw.githubusercontent.com/betayyang/trace-detective/main/docs/screenshots/sentry-2026-12-21/04-h4-v2-trace-issues-0.png)

*Update (Dec 21): a fix suggested in the comments takes H4 to 3/3. I designed it after seeing this failure, so it is not a held-out result; details in What's Next.*

### 7. "200 OK but empty" predicts a wrong answer

Shared run, all 7 variants, HMAC scenario excluded (336 runs, 56 strict failures):

| Empty tool results in the run | Runs | Strict failures |
| :--- | ---: | ---: |
| 0 | 226 | 9 (4.0%) |
| 1–2 | 52 | 11 (21.2%) |
| 3 or more | 58 | 36 (62.1%) |

v1 isn't just dragging the average.
- **Within v1:** 82% (18/22) of runs with 3+ empty results fail, against 12.5% (1/8) with none.
- **Across the six v2 variants:** 50% (18/36) against 3.7% (8/218).
- **Isolated run:** the same pattern, 64.9% against 3.7%.

![Explore: tool calls that returned 0 rows, by variant](https://raw.githubusercontent.com/betayyang/trace-detective/main/docs/screenshots/sentry-2026-12-21/02-explore-empty-results-by-variant.png)

*Per tool call, same window: v1 made 220 empty tool calls, v2 19.*

How well each signal works as a "this answer is probably wrong" alert (shared run, HMAC excluded; isolated run in brackets):

| Signal | Precision | Recall |
| :--- | ---: | ---: |
| Any empty tool result | 42.7% (49.2%) | 83.9% (91.2%) |
| 3+ empty tool results | 62.1% (64.9%) | 64.3% (70.6%) |
| Guard tripped or step cap hit | 73.1% (80.0%) | 33.9% (35.3%) |

### 8. From finding to a live Sentry alert

A span with status `error` does not open an Issue by itself. A monitor does. I created a metric monitor on the high-precision signal:

- **Dataset:** Spans, `count(span.duration)`, 5-minute interval, alert above 0
- **Query:**

```text
span.op:gen_ai.invoke_agent (tags[guardrail.empty_tool_loop_tripped,boolean]:true OR tags[trace_detective.max_steps_exceeded,boolean]:true)
```

![Explore: agent turns where the guard tripped or the step cap was hit, by variant (7/5/5/4/4/2)](https://raw.githubusercontent.com/betayyang/trace-detective/main/docs/screenshots/sentry-2026-12-21/03-explore-guard-or-step-cap-by-variant.png)

*27 turns in all. One is in the HMAC scenario, which the table above excludes, so 26 are counted there. v2-no-guard has no guard and never hit the step cap, so it has no row.*

The monitor was created after the matrix runs, so it never saw them. To check it, I ran a separate smoke test: H4 × v2 × 3, in its own environment. The guard tripped in 2 of the 3 runs, and a few minutes later the monitor opened **`TRACE-DETECTIVE-1`**:

![The monitor firing: issue TRACE-DETECTIVE-1 with the triggered condition](https://raw.githubusercontent.com/betayyang/trace-detective/main/docs/screenshots/sentry-2026-12-21/05-monitor-fired-issue.png)

It catches about a third of wrong answers, and roughly three in four of its alerts are real. That is the trade I want for something that pages. The 3+-empty-results signal catches more but is noisier, so it belongs on a dashboard.

### 9. Faults I didn't write: the OpenTelemetry Demo

Every scenario above is mine. For an outside test, I ran the frozen agent on the [OpenTelemetry Demo](https://github.com/open-telemetry/opentelemetry-demo) (Astronomy Shop, repository at `bae351c`, `latest` images) and the fault flags that ship with it. An importer loads the Demo collector's OTLP file output into the same store; the agent, its system prompt and its tools are unchanged. The pass rule was [committed before the session was collected](https://github.com/betayyang/trace-detective/blob/otel-demo-v3/docs/otel-demo/PREREGISTRATION.md): where the request trace looks clean, v2 must beat v1.

**First attempt (Dec 22): it didn't.**

| | v1 | v2 |
| :--- | :---: | :---: |
| 4 flags that leave an error on the trace (11 runs each) | 9/11 | 10/11 |
| 2 Kafka flags where the request trace is clean (4 runs each) | 0/4 | 0/4 |

Six more runs failed with `429` and are not counted; one flag never fired because of a mistake in my driver ([full results](https://github.com/betayyang/trace-detective/blob/otel-demo-v3/docs/otel-demo/RESULTS.md)).

**One of those v2 runs used 1,094,292 input tokens in 10.8 seconds.** Its `invoke_agent` span ended `ok`, with `Issues: 0`. The trace shows where the tokens went:

```text
gen_ai.chat                       1,212 input tokens
execute_tool get_trace_summary    30 ms   tool.result_bytes = 1,014,341
gen_ai.chat                     363,897 input tokens
gen_ai.chat                     364,346 input tokens
gen_ai.chat                     364,837 input tokens
```

![Sentry Agent Activity for the 1.09M-token v2 run: 4 LLM calls, Errors 0, Issues 0; the selected get_trace_summary span took 30 ms and its tool.result_bytes attribute reads 1014341](https://raw.githubusercontent.com/betayyang/trace-detective/otel-demo-v3/docs/screenshots/sentry-2026-12-23/09-flood-run-trace.png)

*Agent Activity for that run: `Errors 0`, `Issues 0`, 1M tokens. Result Size reads 32.8 kB because my instrumentation stores only the first 32 KB of a tool result on the span. The full size is in `tool.result_bytes`: 1,014,341.*

The `kafkaQueueProblems` flag makes checkout publish 3,000 extra copies of each order message from one span. Two services consume every copy, so one `publish` span had 6,002 linked consumer spans, and v2's integrity audit listed all of them. The "summary" was 1,014,341 bytes for a trace that is 131,135 bytes raw. The runs right after it hit the provider's rate limit.

This is section 1's blind spot in the other direction: a `200 OK` that is far too big is as quiet as one that is empty. `tool.result_bytes` was already on the span. Nothing was watching it.

**Why the answers were wrong too.** Both Kafka flags hit one consumer, `fraud-detection`. One makes it stop polling until the flag is turned off; the other makes it sleep before every record. Either way the order is still consumed, only late. v2's audit asked whether a consumer exists. It found two, so the boundary looked healthy, and v2 blamed `checkout` or `accounting`.

**`v3` changes what the audit reports at an async boundary:**

- consumers are grouped by service, so the summary says `fraud-detection x3001` in one line;
- each group carries its lag behind the publish span (min / median / max);
- any tool result is capped at 64 KB;
- two prompt rules say how to read the lag.

**Retest (Dec 23).** A fresh Demo session, with [gates, trace selection and scoring committed before collection](https://github.com/betayyang/trace-detective/blob/otel-demo-v3/docs/otel-demo/PREREGISTRATION-V3.md). 100 runs, strict scoring. v3 ran three repeats on every Kafka trace and v2 on the stopped-consumer ones; v1 and the two knock-outs ran once per trace:

| Fault | v1 | v2 | v3 | v3 without the lag field | v3 without the prompt rules |
| :--- | :---: | :---: | :---: | :---: | :---: |
| Consumer stopped (`kafkaConsumerDead`) | 0/3 | 1/9 | **9/9** | 0/3 | 3/3 |
| Queue flooded, consumer slowed (`kafkaQueueProblems`) [7] | 0/3 | 0/1 [5] | **9/9** | 0/3 | 3/3 |
| 5 flags that leave an error on the trace | 11/15 [6] | 13/15 | 15/15 | | |
| Slow international shipping (one trace) | 1/1 | 3/3 | 3/3 | 1/1 | 1/1 |

[5] v2 ran once on a flooded trace, on purpose, to reproduce the incident: 1,448,778 input tokens and a wrong answer (`kafka`). v3 on the same trace used about 23,700 tokens and was right in all three repeats.

[6] Strict, as registered. Four of these misses are name forms: `payment-service` for `payment` three times, and one answer that names cart-service without the "Root cause service:" line. Counted by service, v1 is 15/15 here. One stopped-consumer answer wrote `frauddetection`, so on that reading v1 is also 1/3 on that row, and 17/22 overall. That reading is post hoc.

[7] Strict accepts only `fraud-detection`. The pre-registration also defines a lenient reading for this flag, where `checkout` counts too, because checkout is what floods the queue. On that reading v1 is 3/3 and the no-lag knock-out 2/3 on this row; v2 and v3 don't change. In the first attempt it makes v1 1/4; v2 stays 0/4.

- **All five pre-registered gates were met**, one of them (the alert, below) only in an amended form.
- **The lag field does the work, not the prompt.** Without the field, the six Kafka traces go 0/6 (2/6 lenient [7]). Without the two prompt rules, they stay 6/6. One run per trace for each knock-out.
- **No regression on the 17 sandbox scenarios**, rerun the same day × 3: v3 45/51 strict, v2 44/51. v2 was 45/51 on Dec 21; the one run that moved is on H1, where it named `recommendation-service` once. The largest v3 run anywhere used 75,752 input tokens.
- **v2 blames the consumer that worked.** On the stopped-consumer traces it names `accounting` in 7 of 9 runs.

**The alert.** A second metric monitor, on tokens this time:

```text
span.op:gen_ai.invoke_agent gen_ai.usage.input_tokens:>500000      count above 0, 5-minute interval
```

Run over the first attempt's spans, that query matches only the 1.09M-token run. In the retest the monitor fired 8 minutes after the deliberate v2 run started (issue **`TRACE-DETECTIVE-2`**).

It had also fired twice before that, on runs I hadn't planned for: two v1 runs of 760,301 and 515,692 input tokens. v1 reads the raw trace (243–301 KB on those two) and re-sends it on every model call. I had not listed v1 as a risk. The monitor caught it anyway: the issue opened 9 minutes after the first of them. I didn't act on it. The retest ran on, and I [stopped it by hand](https://github.com/betayyang/trace-detective/blob/otel-demo-v3/docs/otel-demo/retest/HALT-2026-12-23.md) about 97 minutes after that run. The stop rule is now checked by the script.

![The token monitor on Dec 23: three spikes, and issue TRACE-DETECTIVE-2 with three open periods](https://raw.githubusercontent.com/betayyang/trace-detective/otel-demo-v3/docs/screenshots/sentry-2026-12-23/10-token-monitor-issue.png)

*Times are UTC. The first two spikes are the unplanned v1 runs; the third is the deliberate v2 run.*

**What this does not show.**

- **v3 was designed after I watched v2 fail on these two faults.** The retest is a fresh sample of the same faults, not new ones. It shows the fix does what it was built for.
- **One session, one model, 22 traces.** v3's 36 passes in 36 runs are not an accuracy figure.
- **Right service, often the wrong mechanism.** In 5 of v3's 9 answers on the stopped consumer, the explanation quotes a "sleeping 3000ms" log line that belongs to the other Kafka fault's window (text search, not hand-graded). `query_service_logs` has no time filter.
- **The slow-shipping flag produced one qualifying trace**, so that row is three runs on one trace.
- **The alert gate was amended twice**: once before collection, to make it decidable, and once partway through, after v1 fired the monitor first.
- **The per-fault questions changed and one overstates.** On Dec 22 the stopped-consumer question said processing "appears to be missing", which was false for the loaded data. On Dec 23 it says it "only happened about two minutes later". All variants got the new wording, so they compare with each other, not with the first attempt's 0/4. The flooded-queue question says "minutes late"; the lag was 37 to 91 seconds.

Every run, the amendments and the cost (about 8.8M input tokens, roughly $4 at list price) are in the [retest results](https://github.com/betayyang/trace-detective/blob/otel-demo-v3/docs/otel-demo/RESULTS-V3-RETEST.md).

## Traces and Screenshots

Most screenshots are inline above. The 2x originals and the exact Explore queries are in [`docs/screenshots/sentry-2026-12-21`](https://github.com/betayyang/trace-detective/tree/main/docs/screenshots/sentry-2026-12-21). Two more views:

**v2's 3-call fix for the 25-guess scenario (Dec 20).** Three calls (`get_trace_summary` → `find_related_traces` → `query_service_logs`) find `inventory-worker`'s `40P01` deadlock.

![v2's three-call diagnosis of inventory-worker in Sentry](https://dev-to-uploads.s3.us-east-2.amazonaws.com/uploads/articles/zuwwwxxqzb2rp791zwww.png)

**What compaction does to a conversation.** The same two-turn scenario (checkout, `payment-service` 504, then refund, `refund-service` ledger lock) under one `gen_ai.conversation.id`, repeat 1: v2 with turn compaction (top), `v2-no-compaction` (bottom).

![Sentry Conversations view of multi-turn-checkout-then-refund with turn compaction (8.5K tokens) and without (10.1K tokens)](https://raw.githubusercontent.com/betayyang/trace-detective/main/docs/screenshots/sentry-2026-12-21/08-conversation-compaction-vs-none.png)

*Turn 1 is about the same size in both; in turn 2 the first model call drops from 2.6K to 1.7K tokens (input plus output), because turn 1's tool output is now a one-line digest. Over all 9 multi-turn runs, turn-2 input falls 28% (5,650 → 4,092) while turn 1 stays flat (3,240 vs 3,309): that is the whole 17% saving.*

## Bonus

**The three bonus checks:**

- **Conversations.** Each turn sets `gen_ai.conversation.id`, so a multi-turn investigation shows up in Sentry as one conversation: a checkout failure (`payment-service` 504), then a refund (`refund-service` ledger lock), across 2 traces and 4 LLM calls (screenshot above). Turn compaction keeps these conversations cheap: collapsing earlier turns' tool output into one-line digests cuts multi-turn input tokens by about 17% (8,890 → 7,401), all of it in the second turn.
- **Broken tool calls.** None of them threw. They returned `200 OK` with zero rows: 220 calls from v1 and 19 from v2 in the main run (section 7). Once every `gen_ai.execute_tool` span carries `tool.result_count`, those calls become an Explore filter and a warning sign: runs with 3+ empty results fail 62% of the time. Three empty results in a row also trip the loop guard, and the guard's span attribute, together with the step-cap flag, is what the monitor behind `TRACE-DETECTIVE-1` watches.
- **Wasted tokens.** The first run burned 35,717 input tokens on 25 blind log queries and still answered `unknown`. On the core suite, v2 cuts input tokens per run by 75% (20,737 → 5,150), and the ablation names the diagnosis protocol as the main lever: without it, tokens rise 72%. The largest waste came later and from v2: 1,094,292 input tokens in one run, from a 1 MB tool result, and 1,448,778 when I reproduced it on purpose (section 9). One cost was hidden at first: cached tokens never reached my parent span until I rolled them up (item 2 below).

**Four more things I learned along the way:**

1. **A run that hits the step cap stays green.** v1's `invoke_agent` span ended `status: ok` with `Issues: 0`. v2 sets `status: error` (`max_steps_exceeded`) and `error.type = MaxStepsExceededError`. Even then, only a monitor turns that into an alert.
2. **Cached tokens didn't reach the parent span.** The auto-instrumented `gen_ai.chat` spans recorded prompt-cache hits (94K cached input tokens in the 4-minute Dec 20 evaluation), but my manual `invoke_agent` span showed 0. `detective.ts` now rolls `prompt_tokens_details.cached_tokens` up into `gen_ai.usage.cache_read.input_tokens`.
3. **Boolean span attributes need typed filters.** `tags[guardrail.empty_tool_loop_tripped,boolean]:true` works in Explore and in monitors. The UI chip reads `guardrail.empty_tool_loop_tripped is true`, but typing `guardrail.empty_tool_loop_tripped:true` matches nothing. Numbers work the same way: `tags[tool.result_count,number]:0`.
4. **Check the cost estimate against your provider's price sheet.** For the 357-run matrix, Sentry's cost estimate (the `gen_ai.cost.*` values on the spans) came to $0.213. The same tokens at Alibaba's published peak rate cost $0.79, or $0.40 off-peak. Sentry's token counts matched my local logs exactly, so the gap is in the price it applies: its figure implies $0.60 per 1M output tokens, against $1.32 listed at peak and $0.66 off-peak. Trust the token counts; for dollar amounts, price the tokens yourself.

## What's Next

- **Fix the knock-out leak and rerun `v2-no-correlation`.** A removed tool should fail loudly instead of silently dropping filters.
- **A time filter on `query_service_logs`.** v3 names the right service on the stopped-consumer fault but often quotes a log line from another fault's window (section 9). After that, more Demo sessions and a second model.
- **Correlate by `messaging.message.id`**, the key v2 already reads but never searches by (H4).
  - *Update (Dec 21):* In the comments, @ritamgit_alt suggested that the guard's hint should list the keys actually on the trace and skip the ones that already came back empty. I built that as a separate variant, `v2-dynamic-hint`, on [branch `feat/dynamic-guard-hint`](https://github.com/betayyang/trace-detective/commit/70e8af3ede8c1b6fd01c398a1a4575ce2030cb49); the frozen `v2` and `main` are untouched. When the guard trips, it now names the untried `*.id` keys it has seen on the trace and still lets `find_related_traces` try each of them once. H4 went from 0/3 to 3/3 in both the shared and the isolated run, for 4–6K more input tokens per run (14.2K–15.8K vs 9.6K–9.8K). Core held at 33/36 strict with no guard trips. H1 dipped to 1/3, but the guard never fired there, so that is n = 3 noise again. A caveat: I designed this fix after watching v2 fail H4, so H4 is no longer a held-out test for this variant. The 3/3 shows the fix does what it was built for, not that it generalizes.
- **A trace-to-eval loop.** Any production span flagged by the monitor becomes a regression case for `npm run eval:matrix`, so Sentry evidence drives the next version instead of prompt drift.
- **An MCP server for the OTel tools**, with `@sentry/node`'s MCP monitoring tracing calls across a real transport boundary.

What's the sneakiest `200 OK` failure you've caught in an agent trace?
