---
title: Every Tool Returned 200 OK. My OpenTelemetry Agent Still Guessed 22 Times and Gave Up.
published: false
tags: devchallenge, sentrychallenge, opentelemetry, ai
cover_image: ./screenshots/00-devto-cover.png
---

*This is a submission for the [Sentry Agent Tracing Challenge](https://dev.to/challenges/sentry-2026-12-02)*

## What I Built

**TraceDetective** is an OpenTelemetry root-cause diagnosis agent running on an open-weight model (`deepseek-v4-flash-0731`) and instrumented end-to-end with **Sentry Agent Tracing** (`@sentry/node` v11.28.0).

The idea is simple: *observability for an observability agent*. Instead of debugging another toy Q&A bot, I built two isolated Node.js processes:

1. **`otel-sandbox` (port `4100`)** — A pure `@opentelemetry/sdk-trace-node` microservice simulator (`api-gateway`, `order-service`, `payment-service`, `inventory-worker`, `webhook-worker`, `refund-service`, `search-service`, `shipping-service`, `fraud-service`, `tax-service`, `notification-worker`). It emits real OpenTelemetry spans into an in-memory OTLP store with realistic Kubernetes, host, mesh, and SDK resource metadata. **Sentry is deliberately not loaded in this process** so the sandbox's `TracerProvider` never collides with Sentry's own instrumentation.
2. **`agent-server` (port `4200`)** — Initializes `@sentry/node` v11 first (`--import ./src/agent/instrument.ts`), runs the diagnostic agent in two modes (**`TraceDetective-v1`** before fixes, **`TraceDetective-v2`** after fixes), tracks multi-turn sessions via `Sentry.setConversationId()`, and serves an interactive comparison UI.

To test realistic distributed-tracing failures — not contrived `throw new Error()` demos — I built a **12-scenario benchmark** across 4 classes:

- **Class A · Tail-sampling blindspots (3 cases):** A failing downstream service (`payment-service`, `fraud-service`, `tax-service`) gets dropped by simulated tail sampling, leaving an unexplained 320–460 ms gap inside the caller span while the error log survives under `order.id`.
- **Class B · Broken async `traceparent` propagation (3 cases):** The HTTP producer returns `200 OK` with zero errors, while the queue consumer (`inventory-worker`, `webhook-worker`, `notification-worker`) starts a separate orphan trace using `ROOT_CONTEXT` linked only by `order.id`.
- **Class C · Multi-turn trace switching (3 cases):** Two verbose 10+ span traces investigated inside one conversation session, testing both raw OTLP JSON prompt bloat and cross-trace context carryover.
- **Class D · Healthy controls (3 cases):** A clean checkout, an expected HTTP `400` expired coupon, and a Redis cache miss that gracefully fell back to PostgreSQL.

## Demo

- **Interactive Static Replay (GitHub Pages, no API keys required):** `https://<YOUR-GITHUB-USERNAME>.github.io/trace-detective/`
- **90-Second Demo Video:** `[EMBED OR LINK YOUR VIDEO HERE]`

![TraceDetective interactive replay UI showing the broken async webhook trace, orphan worker trace, and v1 vs v2 KPI comparison](./screenshots/07-tracedetective-ui.png)

## Code

`[OPTIONAL: ADD YOUR PUBLIC GITHUB REPO LINK FOR trace-detective]`

A full local run takes four commands (no Jaeger, Kafka, or Docker required):

```bash
npm install
cp .env.example .env   # add SENTRY_DSN + OpenAI-compatible API key
npm run dev            # starts otel-sandbox (:4100) + agent-server (:4200)
npm run eval           # runs all 12 scenarios on v1 and v2 and flushes to Sentry
```

## How I Traced My Agent with Sentry

I initialized `@sentry/node` v11 in a preload module (`src/agent/instrument.ts`) before importing Express or the OpenAI SDK so auto-instrumentation captures HTTP and LLM calls automatically:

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

Each agent turn runs inside `Sentry.withIsolationScope()`, sets `Sentry.setConversationId(sessionId)` and `Sentry.setUser({ id: userId, username: userId })`, and creates a `gen_ai.invoke_agent` parent span (`TraceDetective-v1` or `TraceDetective-v2`).

Two implementation details kept the Sentry waterfall clean:

1. **Sibling model and tool spans:** The `openai.chat.completions.create()` call (auto-instrumented as `gen_ai.chat` by `openAIIntegration`) finishes completely *before* any tool executes. Each tool runs inside a manual `gen_ai.execute_tool` span capturing `gen_ai.tool.name`, `gen_ai.tool.call.arguments`, `gen_ai.tool.call.result`, and `tool.result_bytes`. That way LLM latency and tool latency never bleed into each other.
2. **Exact separation of v1 and v2:** Passing distinct `gen_ai.agent.name` values lets Sentry group both versions side-by-side inside the built-in AI Agents dashboards (`Overview`, `Model Details`, `Tool Details`) and `Explore -> Agents`.

Resulting trace hierarchy for a single run:

```text
invoke_agent TraceDetective-v2 (gen_ai.invoke_agent)
├── chat deepseek-v4-flash-0731 (gen_ai.chat)
│   └── POST https://dashscope-intl.aliyuncs.com/.../chat/completions (http.client)
├── execute_tool get_trace_summary (gen_ai.execute_tool)
│   └── GET http://localhost:4100/api/traces/.../summary (http.client)
├── execute_tool inspect_trace_completeness (gen_ai.execute_tool)
│   └── GET http://localhost:4100/api/traces/.../completeness (http.client)
├── execute_tool find_related_traces (gen_ai.execute_tool)
│   └── GET http://localhost:4100/api/traces/search?attrKey=order.id&... (http.client)
├── execute_tool query_service_logs (gen_ai.execute_tool)
└── chat deepseek-v4-flash-0731 (gen_ai.chat)
```

## What the Traces Showed

Across all 12 scenarios (plus the initial smoke test), Sentry ingested **31 agent runs**, **104 LLM calls**, **150 tool calls**, and **375,155 total tokens** (`347,986` input including `229,632` cached input tokens, `27,169` output) at an actual Sentry-calculated model cost of **$0.0241** (`deepseek-v4-flash-0731`, avg `2.18s`, P95 `4.33s` per LLM call).

### 1. Aggregate performance: v1 (Before) vs v2 (After)

| Metric | v1 (Before) | v2 (After) | Change |
| :--- | ---: | ---: | ---: |
| Root-cause accuracy (strict rubric) | 9/12 (75.0%) | 12/12 (100%) | **+25.0 pp** |
| Broken async `traceparent` cases | 0/3 (0%) | 3/3 (100%) | **+100 pp** |
| Avg input tokens / case | 19,638 | 9,337 | **-52%** |
| Avg output tokens / case | 1,001 | 1,259 | +26% |
| Avg tool payload bytes | 16,312 B | 4,914 B | **-70%** |
| Avg latency / case | 9,320 ms | 9,498 ms | +178 ms |
| P95 latency / case | 20,199 ms | 14,673 ms | **-5,526 ms (-27%)** |
| Total est. cost (local estimator) | $0.0762 | $0.0442 | **-42%** |

> **An honest trade-off worth keeping in the data:** On tiny 4-span single-turn traces (`missing-span-*`, `healthy-checkout`), `v2` actually used slightly *more* input tokens (+4% to +50%) because it always runs `inspect_trace_completeness` as a safety check. All of the massive savings came from **broken async traces** and **multi-turn sessions**, where `v1` spiraled into blind log guessing or dragged raw OTLP JSON across turns.

### 2. What went wrong (and why default error dashboards missed it)

I didn't script an artificial retry loop. The real model broke on its own when given only `get_trace` and `query_service_logs` (without `order_id` correlation or cross-trace search):

- **Silent failure #1 — 22 blind `query_service_logs` guesses ending in surrender (`broken-async-webhook-retry-storm`):**
  In trace `061179f2ef104025a5c177d1616eea08`, the primary trace returned `200 OK` because `traceparent` was dropped at the queue boundary. Unable to find errors, `TraceDetective-v1` fired **23 tool calls in a panic** — calling `query_service_logs` **22 times in a row** guessing service names. **18 of those calls returned empty `21 B` payloads (`{"count":0,"logs":[]}`)**. It burned **22,923 input tokens** (`24,378` total, `12.45s`, `63` spans) before hitting the step cap and returning: *"Reached maximum reasoning steps without a final conclusion."*
  Yet on Sentry's **AI Agents Tool Details** dashboard, all **86** `query_service_logs` calls showed **`0` errors** (`Tool Errors: No data to plot`), and the parent `invoke_agent` span reported `Issues: 0`.
- **Silent failure #2 — `v1` went 0/3 on broken async `traceparent` propagation:**
  - On `broken-async-inventory-deadlock`, `TraceDetective-v1` fired **10 tool calls** (6 empty `21 B` misses, 3 duplicate hits, **17,895 input tokens**), never found the PostgreSQL deadlock, and blamed `inventory-service` instead of `inventory-worker`.
  - On `broken-async-email-poison-pill`, `v1` fired **17 tool calls** (**18,622 input tokens**), never found `notification-worker` or the `TemplateRenderError`, and blamed the innocent upstream producer: *"Root Cause — `order-service` published the receipt email message, but no downstream consumer processed it."*
  - Tightening my own eval rubric (which initially had loose substring matching like `'inventory'`) exposed that real **0/3 -> 3/3** gap on Class B incidents.
- **Token bloat in multi-turn conversations (`multi-turn-cross-trace-switch`):**
  When switching from Trace A (17.6 KB raw OTLP JSON) to Trace B (15.1 KB raw OTLP JSON) inside one conversation, `TraceDetective-v1` kept the entire raw K8s/mesh/SDK metadata payload in message history, spiking to **58,206 input tokens** and **20,199 ms** latency.

### 3. How I fixed it (`TraceDetective-v2`)

Based directly on what the Sentry spans showed, I shipped four targeted changes in `v2`:

1. **Projected trace summaries (`get_trace_summary`):** Strips noisy K8s/host/SDK resource attributes while keeping topology, status, offsets, errors, and business keys. Real measured payload cuts: **-83%** on `missing-span-payment-timeout` (`9,942 B -> 1,710 B`), **-85%** on `broken-async-inventory-deadlock` (`9,835 B -> 1,476 B`), and **-88%** on `multi-turn-checkout-then-refund` (`27,333 B -> 3,264 B`).
2. **Structural integrity audit (`inspect_trace_completeness`):** Flags unexplained time gaps inside parent spans (`missing-span` blindspots), dangling `parentSpanId`s, and `messaging.traceparent_propagated=false` boundaries before the model concludes anything.
3. **Cross-trace correlation by business key (`find_related_traces` + `order_id` log filter):** Turns 22 blind `query_service_logs` guesses into a single deterministic lookup. On `broken-async-webhook-retry-storm`, `v2` dropped from **63 spans / 24,378 tokens / FAILED** to **21 spans / 9,026 tokens (-63%) / PASSED**, pinpointing `webhook-worker` HTTP 502 retry exhaustion in orphan trace `6d6de9399705c0e55f69f74a82312694`.
4. **Turn compaction + active `trace_id` anchoring:** Prior-turn tool outputs collapse into compact one-line digests (`[compacted prior-turn tool output; original=...B; traceId=...]`) and each user turn explicitly tags `[ACTIVE_TRACE_ID=...]`. On `multi-turn-cross-trace-switch`, input tokens dropped from **58,206 -> 16,849 (-71%)** and latency dropped from **20.2s -> 14.7s (-27%)**.

## Traces and Screenshots

### 1. Sentry AI Agents Overview (`31` runs, `104` LLM calls, `150` tool calls)
![Sentry AI Agents Overview dashboard](./screenshots/01-ai-agents-overview.png)

### 2. Sentry AI Agents Tool Details — `0` errors despite 22+ wasted empty guesses
Notice `Tool Errors: No data to plot` even while `query_service_logs` racked up **86** calls (`1.53ms` avg latency) because HTTP `200` with `{"count":0,"logs":[]}` looks healthy to standard error monitoring.

![Sentry AI Agents Tool Details dashboard](./screenshots/02-ai-agents-tools.png)

### 3. The smoking gun — `TraceDetective-v1` 63-span waterfall (`061179f2ef104025a5c177d1616eea08`)
Eight `gen_ai.chat` calls and **22 repeated `execute_tool query_service_logs` spans** under `invoke_agent TraceDetective-v1` (`Root Duration: 12.45s`, `Spans: 63`, `Issues: 0`) — ending with max steps exceeded.

![v1 retry storm 63-span Sentry waterfall](./screenshots/03-v1-retry-storm-trace.png)

### 4. The fix — `TraceDetective-v2` conversation (`eval_mxvmurzk-broken-async-webhook-retry-storm-v2`)
Same scenario, same model: `4` LLM calls, `9K` tokens, `6` purposeful tool calls (`find_related_traces` -> `query_service_logs` -> `get_trace_summary` -> `inspect_trace_completeness`), accurate `webhook-worker` diagnosis.

![v2 clean diagnosis conversation in Sentry](./screenshots/04-v2-retry-storm-conv.png)

### 5. Multi-turn Conversations replay (`eval_mxvmurzk-multi-turn-cross-trace-switch-v2`)
Two separate incidents (`shipping-service` carrier timeout -> `payment-service` invalid HMAC) grouped cleanly under one `gen_ai.conversation.id` with `2` traces, `6` messages, `6` LLM calls, and `19K` tokens total.

![Multi-turn Conversations view in Sentry](./screenshots/05-multiturn-conversation.png)

### 6. Sentry AI Agents Model Details (`deepseek-v4-flash-0731`)
Real provider cost and prompt caching automatically tracked across all `104` calls (`347,986` input, `229,632` cached input, `27,169` output, `$0.0241` total).

![Sentry AI Agents Model Details dashboard](./screenshots/06-ai-agents-models.png)

## Bonus

Inspecting the actual Sentry UI turned up two subtle observability findings beyond the agent bugs themselves:

1. **Silent `max_steps` failures stay green unless you explicitly set span status:** Our `v1` trace that returned *"Reached maximum reasoning steps without a final conclusion"* stayed `status: ok` (`Issues: 0`). After seeing that in Sentry, I patched `src/agent/detective.ts` so `v2` explicitly sets `agentSpan.setStatus({ code: 2, message: 'max_steps_exceeded' })` and `error.type = 'MaxStepsExceededError'` when hitting the step ceiling — making silent stalls visible to error alerts.
2. **Cached input token rollup on manual parent spans:** Child `gen_ai.chat` spans (auto-instrumented by `openAIIntegration`) captured **229,632 cached input tokens** on `deepseek-v4-flash-0731` — about **66% of total input tokens** — while our manual parent `invoke_agent` span reported `gen_ai.cost.cache_read.input_tokens: 0`. Relying on Sentry's `Model Details` dashboard (which aggregates directly from child `gen_ai.chat` spans) gave us the true cost picture (`$0.0241`), far more accurate than our rough local estimator (`$0.0762 + $0.0442`). I also patched `detective.ts` to roll `prompt_tokens_details.cached_tokens` up onto `gen_ai.usage.cache_read.input_tokens` on the parent span for future runs.

Every single number, trace ID, and screenshot above came from real `deepseek-v4-flash-0731` runs against real OpenTelemetry spans. What stood out most wasn't just the `-52%` average token cut or the `-70%` tool payload drop — it was seeing a tool call that returned `HTTP 200 OK` 22 times in a row quietly stall an entire agent run while every traditional error metric stayed completely green.
