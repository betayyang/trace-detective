---
title: I Backtested My Agent's Sentry Alert on Faults I Didn't Write. It Missed a 1,094,292-Token Run.
published: true
tags: devchallenge, sentrychallenge, opentelemetry, ai
cover_image: https://dev-to-uploads.s3.us-east-2.amazonaws.com/uploads/articles/s3ir3zks00uabztzrxtt.png
---

*This is a submission for the [Sentry Agent Tracing Challenge](https://dev.to/challenges/sentry-2026-12-02)*

On Dec 22 at 13:54 UTC my Sentry monitor fired: my OpenTelemetry diagnosis agent was stuck in a loop. Twenty-eight minutes later the same agent spent **1,094,292 input tokens** in **10.8 seconds** on another fault and named the wrong service. Its span ended `ok`, the trace said **`Issues: 0`**, and the monitor stayed closed.

![Sentry Agent Activity for the 1.09M-token run: Errors 0, Issues 0, 1M tokens](https://dev-to-uploads.s3.us-east-2.amazonaws.com/uploads/articles/su8s3rcfjiq8217jvxhr.png)

*That run in Sentry: `Errors 0`, `Issues 0`, 1M tokens. The selected tool span took 30 ms. Result Size reads 32.8 kB because the agent keeps only the first 32 KB of a result on the span; `tool.result_bytes` records the full 1,014,341.*

I had measured that monitor before I trusted it. On my own test scenarios, 73% of the runs it flagged had a wrong answer, and it flagged 34% of all wrong answers. Both numbers were honest. Neither told me anything about this run, because I had written every fault in that test set.

So this entry does the usual things and then checks them. The agent is traced end to end with Sentry Agent Tracing: conversations, model and tool spans, token usage, and two metric monitors that have each opened an Issue. Then I **backtest the monitors**. I take the trace ids each monitor's query matches in Sentry and join them to runs whose answers are already scored: 336 on scenarios I wrote, 130 on faults I didn't.

## TL;DR

- **The failure.** A tool call that returns `200 OK` and nothing useful: empty (18 of 25 blind log queries in one run) or far too big (a 1 MB "summary"). No error, no Issue.
- **The signal.** `tool.result_count` and `tool.result_bytes` on every `gen_ai.execute_tool` span, and two attributes on the agent span, set when the loop guard blocks a call or the step cap ends the run. A Sentry metric monitor watches the last two.
- **On my own scenarios** it flags 26 runs, 19 of them wrong (73%). That is 19 of 56 wrong answers (34%).
- **On faults I didn't write** (130 runs on the OpenTelemetry Demo) the first number holds: 12 runs flagged, 9 of them wrong (75%). The breakdown doesn't. The monitor never flags v1, the first agent (0 of 37 runs, 16 of them wrong by the strict rule), and it was live and silent for a run that cost 1,094,292 input tokens.
- **What came out of it.** A second monitor, on input tokens, that my own scenarios could never have triggered: their largest turn used 46,021 tokens. A day later it fired three times, twice unplanned. And a fixed agent, v3: 18/18 on a fresh sample of the two Kafka faults, where v2 got 1/10.

---

## What I Built

**TraceDetective** is a root-cause diagnosis agent that reads OpenTelemetry traces. It runs on an open-weight model (`deepseek-v4-flash-0731`, through Alibaba Cloud Model Studio) and is instrumented with **Sentry Agent Tracing** (`@sentry/node` v11.28.0).

It is two Node.js processes: a sandbox of simulated microservices on plain `@opentelemetry/sdk-trace-node` with no Sentry SDK, and the agent server.

It is tested on two kinds of fault:

- **17 scenarios I wrote**: dropped spans, a broken async `traceparent`, multi-turn conversations, healthy controls, and 5 held-out cases committed after the agent was frozen.
- **8 faults I didn't write**: the failure scenarios that ship with the [OpenTelemetry Demo](https://github.com/open-telemetry/opentelemetry-demo) as feature flags. An importer loads the Demo collector's OTLP output into the same store. The agent, its prompt and its tools are unchanged.

Three agent versions appear below: `v1` (the first one), `v2` (five fixes: a trace-integrity audit, correlation tools, a diagnosis protocol, turn compaction and a loop guard) and `v3` (written after the Demo).

## Demo

**Interactive replay (GitHub Pages, no API keys needed):** https://betayyang.github.io/trace-detective/

Pick a run and a repeat, and put any two agent variants side by side.

![TraceDetective interactive replay comparing two variants](https://dev-to-uploads.s3.us-east-2.amazonaws.com/uploads/articles/s5jnb914pb5z532irhvl.png)

## Code

https://github.com/betayyang/trace-detective

```bash
git checkout otel-demo-v3
npm install
cp .env.example .env     # SENTRY_DSN + an OpenAI-compatible API key
npm run dev              # sandbox + agent server
# 7 variants × 17 scenarios × 3 repeats
npm run eval:matrix -- --suite all --repeats 3
# joins Sentry's matches to the scored runs; needs no keys
npm run alert:backtest
```

The backtest, the Demo importer, `v3`, the pre-registrations and every results file are on [branch `otel-demo-v3`](https://github.com/betayyang/trace-detective/tree/otel-demo-v3/docs/alert-backtest). `alert:backtest` reads only committed files, so anyone can rerun it.

## How I Traced My Agent with Sentry

`@sentry/node` v11 is initialised in a preload script that loads before Express and the OpenAI SDK:

```ts
Sentry.init({
  dsn: process.env.SENTRY_DSN,
  environment: process.env.SENTRY_ENVIRONMENT || 'local-dev',
  release: 'trace-detective@1.0.0',
  tracesSampleRate: 1.0,
  dataCollection: { genAI: { inputs: true, outputs: true } },
});
```

Each turn runs inside `Sentry.withIsolationScope()`, calls `Sentry.setConversationId(sessionId)` and opens a parent `gen_ai.invoke_agent` span. Four choices made the traces queryable, and later made the backtest possible:

1. **Model and tool spans are siblings.** Each model call (auto-instrumented as `gen_ai.chat`) finishes before a tool runs in its own manual `gen_ai.execute_tool` span, so model latency never absorbs tool latency.
2. **One `gen_ai.agent.name` per agent version**, so Explore can group any metric by version.
3. **Failure signals are span attributes, not log lines**: `tool.result_count` and `tool.result_bytes` on every tool span, `guardrail.empty_tool_loop_tripped` and `trace_detective.max_steps_exceeded` on the agent span.
4. **One Sentry environment per experiment, and every scored run stores its Sentry trace id** next to its answer. That id is the join key for the backtest.

## What the Traces Showed

### 1. The failure: 25 guesses, zero errors

On one of my scenarios the request trace was entirely green. The failing `inventory-worker` ran in an orphan trace, linked to the request only by `order.id`, and v1 could filter logs only by service and trace id. It fired **25 `query_service_logs` calls in a row**. Every one returned `200 OK`; 18 came back `{"count":0,"logs":[]}`. The run burned **35,717 input tokens in 13.5 seconds**, hit the step cap of 8 model calls and answered `unknown`. Its span ended `ok`.

![Sentry Conversations timeline of the v1 run: 8 LLM calls, 26 tool calls, Errors 0](https://dev-to-uploads.s3.us-east-2.amazonaws.com/uploads/articles/o2m58x7dkvcxs71qogv1.png)

*Sentry's Conversations view of that run: 8 LLM calls, 26 tool calls, `Errors 0`. Eighteen rows are 21 B, the size of an empty result.*

Sentry's Tool Errors chart said "No data to plot". An empty `200 OK` is invisible to error monitoring.

### 2. The fix, measured

v2 reads a trace's shape before it reads logs: unexplained time gaps, and producers with no consumer. Same model, 12 core scenarios × 3 repeats:

| Metric | v1 | v2 |
| :--- | ---: | ---: |
| Strict accuracy (36 runs) | 16/36 | **33/36** |
| Avg input tokens per run | 20,737 | **5,150 (−75%)** |
| Avg tool calls per run | 7.6 | 2.1 |
| p50 latency | 8.8 s | 5.3 s |

![Sentry Explore table, one row per agent variant](https://dev-to-uploads.s3.us-east-2.amazonaws.com/uploads/articles/s12uxwbohr0ppf9ow9tl.png)

*Explore, grouped by `gen_ai.agent.name`: input tokens and p50 latency per turn, one row per variant.*

On the three held-out scenarios that were not designed alongside v2's fixes, v2 only ties v1 (9/9 each). The ablation of the five fixes and the cases where v2 loses are in the [long version](https://github.com/betayyang/trace-detective/blob/otel-demo-v3/docs/article-long-version.md).

### 3. From a signal to an alert

Empty results predicted wrong answers. The table covers all seven variants (v1, v2, and v2 with each of its five fixes removed in turn): 336 runs, 56 of them wrong. One scenario is excluded: its rubric is disputed, and it holds all three of v2's core misses.

| Signal | Runs flagged | Of those, wrong | Share of wrong answers flagged |
| :--- | ---: | ---: | ---: |
| Any empty tool result | 110 | 47 (43%) | 84% |
| 3 or more empty tool results | 58 | 36 (62%) | 64% |
| Loop guard blocked a call, or step cap hit | 26 | 19 (73%) | 34% |

A span with status `error` opens no Issue by itself. A monitor does. I put a metric monitor on the last row, the quietest signal: `count(span.duration)` above 0 in a 5-minute window, with no environment filter, on this query:

```text
span.op:gen_ai.invoke_agent
(tags[guardrail.empty_tool_loop_tripped,boolean]:true
 OR tags[trace_detective.max_steps_exceeded,boolean]:true)
```

Then I staged a test: three v2 runs on a held-out scenario. The guard blocked a call in two of them, and six minutes later the monitor opened **`TRACE-DETECTIVE-1`**.

![The monitor firing: issue TRACE-DETECTIVE-1 with the triggered condition](https://dev-to-uploads.s3.us-east-2.amazonaws.com/uploads/articles/2f1nvhpkx84wr5c38ndn.png)

### 4. Faults I didn't write

Everything so far is my own test set. On Dec 22 I ran the frozen agents on the OpenTelemetry Demo's faults, with the [pass rule committed before the session](https://github.com/betayyang/trace-detective/blob/otel-demo-v3/docs/otel-demo/PREREGISTRATION.md).

On the 11 traces where a fault leaves an error, both agents did well (v1 9/11, v2 10/11). On the 4 traces from the two Kafka faults, where the request trace is clean, each got **0 of 4**.

The monitor was live the whole time. At 13:54 UTC it fired for a v2 run that was stuck on a stopped Kafka consumer until the loop guard blocked a call. At 14:22 this happened:

```text
gen_ai.chat            1,212 input tokens
execute_tool get_trace_summary      30 ms
  tool.result_bytes = 1,014,341
gen_ai.chat          363,897 input tokens
execute_tool x2                both empty
gen_ai.chat          364,346 input tokens
execute_tool x2                   1 empty
gen_ai.chat          364,837 input tokens
```

One Demo fault makes checkout publish 3,000 extra copies of each order message. v2's integrity audit listed all 6,002 linked consumer spans, so the "summary" of a 131 KB trace came back at 1 MB. The model read it three times and blamed the wrong service. The span ended `ok`, and the next runs hit the provider's rate limit.

The monitor did not fire. The loop guard sets its attribute only when it *blocks* a call: an exact repeat, or any call after three empty results in a row. This run made five tool calls, never more than two empty in a row, and then answered. Three of the five came back empty, so the "3 or more empty results" signal was true for this run. That is the signal I had left off the pager for being too noisy.

![Sentry's loop monitor on Dec 22: one issue opened at 1:54 PM, then a flat line](https://dev-to-uploads.s3.us-east-2.amazonaws.com/uploads/articles/hf08pvm30kk9s9l4bek9.png)

*The same monitor from 13:00 to 15:00 UTC: one alert at 13:54, a flat line at 14:22.*

### 5. The backtest

One miss is an anecdote, so I scored the monitor like a classifier. [`npm run alert:backtest`](https://github.com/betayyang/trace-detective/blob/otel-demo-v3/src/eval/alert-backtest.ts) takes the trace ids the monitor's exact query matches in Sentry and joins them to the scored runs. The project has 742 scored runs. Sentry's query matches 59 of them, the same 59 my harness recorded as flagged. The table covers 466 runs and 38 of the 59; the rest are two reruns of my scenarios (153 and 102 runs) and the disputed scenario (21).

"Wrong" is the strict score: my harness's in my scenarios (the exact service, in every turn), the pre-registered rule on the Demo (the answer must name the expected service). Demo rows pool both sessions: 30 runs on Dec 22 and 100 in the Dec 23 retest (§7).

| Where | Agent | Runs | Wrong | Flagged | Flagged and wrong |
| :--- | :--- | ---: | ---: | ---: | ---: |
| My scenarios | v1 | 48 | 26 | 5 | 5 |
| | v2 | 48 | 3 | 4 | 2 |
| | v2 minus one fix (5 variants) | 240 | 27 | 17 | 12 |
| | **all** | **336** | **56** | **26** | **19** |
| Demo faults | v1 | 37 | 16 | **0** | 0 |
| | v2 | 43 | 16 | 7 | 7 |
| | v3 and its 2 ablations | 50 | 6 | 5 | 2 |
| | **all** | **130** | **38** | **12** | **9** |

- **The two "all" rows look alike**, and that is the trap: 19 of 26 flagged runs are wrong (73%) against 9 of 12 (75%). The share of wrong answers flagged is lower, 24% against 34%.
- **The monitor cannot see v1 on the Demo.** v1 has no loop guard, so only the step cap can flag it. In my scenarios it hit the cap 5 times. On the Demo it never did: 28 of its 37 runs made exactly two tool calls and answered, right or wrong.
- **When it flags v2, v2 is wrong** (7 of 7), but that is only 7 of v2's 16 wrong answers.

The strict rule is harsh on the Demo. A miss is sometimes the right service under another name (`payment-service` for `payment`), or `checkout`, where two of the faults are injected. Counting both as right (the most forgiving reading), v1 has 5 wrong answers there, not 16, and the Demo "all" row has 22 wrong, 7 of them flagged. The "Flagged" column does not move.

The sample is thin: the 12 flagged Demo runs sit on 7 distinct traces, six of the runs are v2 on one fault, and live they arrived as three alerts. [All four readings, and the 12 runs one by one](https://github.com/betayyang/trace-detective/blob/otel-demo-v3/docs/alert-backtest/RESULTS.md).

### 6. The alert my own tests could not have produced

A second monitor, on tokens:

```text
span.op:gen_ai.invoke_agent
gen_ai.usage.input_tokens:>500000
```

No run in my own scenarios could have triggered it, or told me I needed it: the largest agent turn there used 46,021 input tokens. The threshold came from the Dec 22 run, so that session is no test of it. Dec 23 is. On a fresh Demo session it fired three times (issue **`TRACE-DETECTIVE-2`**):

- **Twice unplanned, on v1 runs** (760,301 and 515,692 input tokens). v1 reads the raw trace and re-sends it on every model call. This is the agent the first monitor cannot see.
- **Once on purpose**, 8 minutes after I reproduced the flood with v2 (1,448,778 tokens).

![The token monitor on Dec 23: three spikes, and issue TRACE-DETECTIVE-2 with three open periods](https://dev-to-uploads.s3.us-east-2.amazonaws.com/uploads/articles/pvc06i0ogrt280ihjsq1.png)

*Times are UTC. The first two spikes are the unplanned v1 firings; the third is the deliberate v2 run.*

It is a cost alert, not a correctness alert, though all three answers were wrong by the strict rule. And an alert is not an action. The first one fired 9 minutes after its run started; I let the retest go on and stopped it by hand about 97 minutes after that run. The stop rule is now checked by the script.

### 7. Fixing the agent: v3

Both Kafka faults hit one consumer, `fraud-detection`. One stops it polling for a while; the other slows it down. The order is still consumed, only late. v2's audit asked whether a consumer exists, found two, and blamed `checkout` or `accounting`.

`v3` groups consumers by service (`fraud-detection x3001` on one line), reports each group's lag behind the publish span, and caps any tool result at 64 KB. Retest on a fresh session, with [gates and scoring committed before collection](https://github.com/betayyang/trace-detective/blob/otel-demo-v3/docs/otel-demo/PREREGISTRATION-V3.md), strict scoring:

| Fault | v1 | v2 | v3 | v3 without the lag field | v3 without its 2 new prompt rules |
| :--- | :---: | :---: | :---: | :---: | :---: |
| Consumer stopped | 0/3 | 1/9 | **9/9** | 0/3 | 3/3 |
| Queue flooded, consumer slowed | 0/3 | 0/1 | **9/9** | 0/3 | 3/3 |
| 5 faults that leave an error on the trace | 11/15 | 13/15 | 15/15 | | |
| Slow shipping call | 1/1 | 3/3 | 3/3 | 1/1 | 1/1 |

The lag field does the work, not the prompt. On the flooded trace v3 used about 23,700 input tokens where v2 used 1,448,778.

Two cautions. I designed v3 after watching v2 fail on these two faults, so this is a fresh sample of the same faults, not new ones. And by service instead of by exact name, v1 is 15/15 on the five error faults. [Full retest results](https://github.com/betayyang/trace-detective/blob/otel-demo-v3/docs/otel-demo/RESULTS-V3-RETEST.md).

### 8. What no alert here catches

Neither monitor's query matches most of the wrong answers on the Demo. Under the strict reading the first monitor's query matches 9 of the 38 and the token query 3 more (it matches four runs; the Dec 23 flood run is already among the 9), which leaves 26; under the most forgiving reading, 13 of 22 are left. Those runs end `ok`, block no call and stay under the token threshold. Span attributes can catch an agent that is stuck or expensive. They cannot catch one that is calmly wrong; that takes scored runs, which is what the backtest joins against.

Limits: these are repeated runs over 37 Demo traces, one model, two sessions. The first monitor's query was fixed before any Demo run; the token threshold was not.

## Traces and Screenshots

The screenshots are inline above; originals and the exact Explore queries are in [`docs/screenshots`](https://github.com/betayyang/trace-detective/tree/otel-demo-v3/docs/screenshots), one folder per capture date. The backtest's input, [`sentry-export.json`](https://github.com/betayyang/trace-detective/blob/otel-demo-v3/docs/alert-backtest/sentry-export.json), holds what each monitor's query matched and when each was open.

Two more views. Sentry's AI Agents overview, filtered to v1 (top) and v2 (bottom), over all 17 of my scenarios × 3 repeats:

![Sentry AI Agents overview, v1 above v2: 60 agent runs each, 359 tool calls against 125](https://dev-to-uploads.s3.us-east-2.amazonaws.com/uploads/articles/m1vvngv03oz62tj683d5.png)

*Sentry counts 60 agent runs each: 51 conversations, 9 of them with a second turn. v1 made 359 tool calls, 298 of them `query_service_logs`; v2 made 125.*

And v2's fix for the 25-guess scenario: three calls (`get_trace_summary` → `find_related_traces` → `query_service_logs`) find `inventory-worker`'s deadlock.

![v2's three-call diagnosis of inventory-worker in Sentry](https://dev-to-uploads.s3.us-east-2.amazonaws.com/uploads/articles/zuwwwxxqzb2rp791zwww.png)

## Bonus

- **Conversations.** Each turn sets `gen_ai.conversation.id`, so a multi-turn investigation is one conversation in Sentry. The same id told me which unscored spans were pilot runs and which were retries when I reconciled Sentry against my results files.
- **Broken tool calls.** None of mine threw. They returned `200 OK` with zero rows (220 calls from v1 and 19 from v2 in the main run) or with 1 MB. `tool.result_count` and `tool.result_bytes` turn both into an Explore filter.
- **Wasted tokens.** 35,717 on 25 blind queries, and 1,094,292 on one oversized tool result. On the core suite v2 cuts input tokens per run by 75%.

Three traps I hit in Sentry:

1. **A query that parses and never matches.** Written without the type annotations (`guardrail.empty_tool_loop_tripped:true OR …`), the first monitor's query matches 0 spans. With `tags[…,boolean]:true` it matches the 59 above. A monitor built on the first form would never open.
2. **Cached tokens didn't reach my parent span** until I rolled `prompt_tokens_details.cached_tokens` up into `gen_ai.usage.cache_read.input_tokens`.
3. **Price the tokens yourself.** Sentry's token counts matched my logs exactly. Its cost estimate for the 357-run matrix was $0.213, against $0.79 at my provider's list price.

## What's Next

- **Roll the empty-result count up onto the agent span**, so "3 or more empty results" can be a monitor, and backtest it before it pages anyone.
- **Rerun the backtest whenever a monitor's query changes**, like a test suite.
- **Correlate by `messaging.message.id`.** In the comments, @ritamgit_alt suggested that the guard's hint should list the keys actually on the trace. Built as [`v2-dynamic-hint`](https://github.com/betayyang/trace-detective/commit/70e8af3ede8c1b6fd01c398a1a4575ce2030cb49), it took one held-out scenario from 0/3 to 3/3 (designed after the failure, so no longer a held-out result).

Have you ever checked an alert against runs you had already scored?
