---
title: Every Tool Returned 200 OK. My OpenTelemetry Agent Still Guessed 25 Times and Gave Up.
published: false
tags: devchallenge, sentrychallenge, opentelemetry, ai
cover_image: ./screenshots/00-devto-cover.png
---

*This is a submission for the [Sentry Agent Tracing Challenge](https://dev.to/challenges/sentry-2026-12-02)*

My OpenTelemetry diagnosis agent fired **25 consecutive `query_service_logs` calls**, burned **35,717 input tokens** over **13.5 seconds**, hit the step cap, and gave up with *"Reached maximum reasoning steps without a final conclusion."*

Every single tool returned **HTTP 200 OK**. Sentry's **Tool Errors** chart was completely blank (`No data to plot`), and the parent trace reported **`Issues: 0`**.

Only by opening the Sentry AI Agents trace waterfall and Conversations replay did I see what actually happened — and fix my agent across all **12 realistic distributed-tracing scenarios**, lifting accuracy from **6/12 (50%) to 12/12 (100%)** while cutting average input tokens by **78%**, tool payloads by **84%**, average latency by **42%**, and P95 latency by **52%**.

---

## What I Built

**TraceDetective** is an *observability-for-an-observability-agent* benchmark running on an open-weight model (`deepseek-v4-flash-0731`) and instrumented end-to-end with **Sentry Agent Tracing** (`@sentry/node` v11.28.0).

Two isolated Node.js processes keep OpenTelemetry `TracerProvider` instances from colliding:

```text
┌────────────────────────────────────┐      ┌──────────────────────────────────────────┐
│  otel-sandbox (:4100)              │      │  agent-server (:4200)                    │
│  Pure @opentelemetry/sdk-trace-node│◄────►│  @sentry/node v11 (--import preload)     │
│  NO Sentry SDK loaded              │ HTTP │  TraceDetective-v1  vs  TraceDetective-v2│
│                                    │      │  deepseek-v4-flash-0731 + ToolLoopGuard  │
│  11 simulated microservices        │      │  + Sentry.setConversationId()            │
│  → In-memory OTLP store + logs     │      │  → Exports spans to Sentry Cloud         │
└────────────────────────────────────┘      └──────────────────────────────────────────┘
```

I tested **v1 (Before)** and **v2 (After)** against **12 real-span OpenTelemetry scenarios** across four classes:

- **Class A · Tail-sampling blindspots (3 cases):** Failing downstream spans (`payment-service`, `fraud-service`, `tax-service`) are dropped by simulated tail sampling. The parent `order-service` span carries **no `rpc.peer.service` spoiler**, and the legacy downstream logger omits `traceId` — leaving an unexplained ~320–460 ms gap while error logs survive only under `order.id`.
- **Class B · Broken async `traceparent` propagation (3 cases):** The HTTP producer returns `200 OK` with zero errors. The queue consumer (`inventory-worker`, `webhook-worker`, `notification-worker`) starts a separate orphan trace using `ROOT_CONTEXT`, correlated only by `order.id`.
- **Class C · Multi-turn trace switching (3 cases):** Two verbose 10+ span traces investigated inside one conversation session, testing raw OTLP JSON prompt bloat and cross-trace contamination.
- **Class D · Healthy controls (3 cases):** Clean checkout, expected HTTP `400` expired coupon, and a Redis cache miss that fell back gracefully to PostgreSQL.

## Demo

- **Interactive Static Replay (GitHub Pages, no API keys required):** https://betayyang.github.io/trace-detective/
- **60–90s Demo Video:** `[EMBED OR LINK YOUR VIDEO HERE]`

![TraceDetective interactive replay UI comparing v1 vs v2 on broken-async-inventory-deadlock](./screenshots/07-tracedetective-ui.png)

## Code

https://github.com/betayyang/trace-detective

No Docker, Kafka, or Jaeger required — runs locally:

```bash
npm install
cp .env.example .env   # add SENTRY_DSN + OpenAI-compatible API key
npm run dev            # starts otel-sandbox (:4100) + agent-server (:4200)
npm run eval           # quick run: 12 core scenarios on v1 and v2, flushed to Sentry
npm run eval:matrix -- --suite all --repeats 3   # 7 variants × 17 scenarios × 3 repeats, lenient + strict
```

## How I Traced My Agent with Sentry

I initialized `@sentry/node` v11 inside a preload script (`src/agent/instrument.ts`) loaded before Express or the OpenAI SDK:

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

Every turn executes inside `Sentry.withIsolationScope()`, calls `Sentry.setConversationId(sessionId)` and `Sentry.setUser(...)`, and opens a parent `gen_ai.invoke_agent` span (`TraceDetective-v1` or `TraceDetective-v2`).

Two choices kept the Sentry waterfall clean and comparable:

1. **Sibling model and tool spans:** Each `openai.chat.completions.create()` call (auto-instrumented as `gen_ai.chat` by `openAIIntegration`) finishes *before* any tool executes. Tools run inside manual `gen_ai.execute_tool` spans recording `gen_ai.tool.name`, arguments, result, and `tool.result_bytes`, so model latency never absorbs tool latency.
2. **Versioned agent names:** Distinct `gen_ai.agent.name` values (`TraceDetective-v1` vs `TraceDetective-v2`) let Sentry plot both versions cleanly inside **Dashboards → AI Agents** and **Explore → Agents**.

## What the Traces Showed

### 1. Full 12-scenario benchmark: v1 (Before) vs v2 (After)

Exact client-side totals recorded in `docs/eval-summary.md` (`deepseek-v4-flash-0731`, strict rubric):

| Metric | v1 (Before) | v2 (After) | Change |
| :--- | ---: | ---: | ---: |
| Root-cause accuracy | 6/12 (50.0%) | 12/12 (100%) | **+50.0 pp** |
| Avg input tokens / case | 22,891 | 5,010 | **-78%** |
| Avg output tokens / case | 1,119 | 520 | **-54%** |
| Avg tool payload bytes | 16,528 B | 2,631 B | **-84%** |
| Avg latency / case | 8,994 ms | 5,199 ms | **-3,795 ms (-42%)** |
| P95 latency / case | 15,607 ms | 7,482 ms | **-8,125 ms (-52%)** |
| Total est. cost (local estimator) | $0.0883 | $0.0221 | **-75%** |

`v2` beat `v1` on **every single scenario** — even the healthy controls (`healthy-checkout`: `5,072 -> 3,003` input tokens, **-41%**; `cache-miss-fallback-ok`: `3,510 -> 2,793`, **-20%**).

*(Total Sentry-calculated provider cost for the entire 4-minute eval window was just **$0.014** on `deepseek-v4-flash-0731`, thanks in part to `94K` cached input tokens captured on `Model Details`.)*

### 2. What went wrong in `v1` — all 3 failure classes broke it

- **Class A · Tail-sampling blindspot (`0/3` passed):** With no `rpc.peer.service` spoiler on `order-service` and no `traceId` on the legacy downstream logger, `v1` blamed the innocent parent **`order-service`** on all three missing-span incidents (`payment-service` 504, `fraud-service` 503, `tax-service` 429).
- **Class B · Broken async `traceparent` (`1/3` passed, massive token burn):**
  On `broken-async-inventory-deadlock` (Sentry trace `caccabbf754641878db90d141ba40abd`), the primary trace was 100% green. `TraceDetective-v1` panicked into **26 tool calls** — **25 `query_service_logs` guesses** — burning **35,717 input tokens** over **13.50s** (`69` spans, **`Issues: 0`**) before hitting max steps and returning `unknown`. On `broken-async-email-poison-pill`, `v1` burned **19,289 input tokens** and blamed `order-service`.
- **Class C · Multi-turn context bloat & contamination (`2/3` passed):**
  On `multi-turn-checkout-then-refund`, dumping raw verbose OTLP JSON (`27.3 KB` + `22.5 KB`) ballooned `v1` to **66,055 input tokens** and leaked **`card issuer`** from Turn 1 into Turn 2's refund diagnosis.

### 3. How I fixed it (`TraceDetective-v2`)

Every fix came directly from inspecting Sentry spans and conversations:

1. **Embedded integrity audit + strict early-stop (`get_trace_summary`):** Instead of forcing a second tool round-trip for `inspect_trace_completeness`, `get_trace_summary` strips noisy K8s/host/SDK metadata (**-82% to -88%** smaller payloads) and embeds a compact `integrity` object (`isComplete`, `unexplainedGapMs`, `gapParentService`, `brokenAsyncOrderIds`). Healthy and complete traces early-stop in **1 tool call**.
2. **Business-key correlation (`find_related_traces` + `order_id` log filter):** Turns 25 blind log guesses into deterministic lookups. On `broken-async-inventory-deadlock`, `v2` dropped from **69 spans / 35,717 input tokens / FAILED** to **3 tool calls / 5,310 input tokens (-85%) / 6.1s (-55%) / PASSED**, finding `inventory-worker`'s `ERROR 40P01 PostgresDeadlockError` in orphan trace `17df7c6e27e2aa3004c8dc6922c91a03`.
3. **Turn compaction + active `trace_id` anchoring:** Prior-turn tool payloads collapse to one-line digests and every turn tags `[ACTIVE_TRACE_ID=...]`. On `multi-turn-checkout-then-refund`, input tokens dropped from **66,055 -> 7,849 (-88%)** with zero cross-trace carryover (`2` tool calls total across both turns).
4. **Generic empty-tool loop circuit breaker (`ToolLoopGuard`):** Blocks duplicate `(tool, args)` calls and trips after **3 consecutive empty tool results**, tagging `guardrail.empty_tool_loop_tripped=true` on the Sentry span so blind shotgun loops can't silently burn budgets in production.

## Traces and Screenshots

### 1. Sentry AI Agents Overview (`Dec 20, 10:15–10:19 AM UTC`)
![Sentry AI Agents Overview dashboard](./screenshots/01-ai-agents-overview.png)

### 2. Sentry AI Agents Tool Details — `0` errors despite 25+ empty guesses
`Tool Errors: No data to plot.` while `query_service_logs` took **90** calls (`2.25ms` avg) — HTTP `200` with `{"count":0,"logs":[]}` is invisible to default error monitoring.

![Sentry AI Agents Tool Details dashboard](./screenshots/02-ai-agents-tools.png)

### 3. The smoking gun — `v1` 69-span waterfall (`caccabbf754641878db90d141ba40abd`)
`invoke_agent TraceDetective-v1`: `Root Duration 13.50s`, `Spans 69`, `Issues 0`, packed with repeated `execute_tool query_service_logs` calls until max steps ran out.

![v1 broken-async-inventory-deadlock 69-span Sentry waterfall](./screenshots/03-v1-retry-storm-trace.png)

### 4. The fix — `v2` 3-call conversation (`eval_mxvowla3-broken-async-inventory-deadlock-v2`)
Same scenario, same model: **`LLM Calls 3`**, **`Tokens 5.9K`**, `get_trace_summary` → `find_related_traces` → `query_service_logs`, exact `inventory-worker` PostgreSQL deadlock diagnosis.

![v2 clean inventory-worker diagnosis conversation in Sentry](./screenshots/04-v2-retry-storm-conv.png)

### 5. Multi-turn Conversations replay (`eval_mxvowla3-multi-turn-checkout-then-refund-v2`)
Checkout (`payment-service` 504) → Refund (`refund-service` ledger lock conflict) under one `gen_ai.conversation.id`: **`Traces 2`**, **`LLM Calls 4`**, **`Tokens 8.6K`** — down from `v1`'s `66,055` input tokens and cross-trace leak.

![Multi-turn Conversations view in Sentry](./screenshots/05-multiturn-conversation.png)

### 6. Sentry AI Agents Model Details (`deepseek-v4-flash-0731`)
Automatic cost and caching breakdown for the 4-minute eval window (`$0.014` total, `88` requests, `0` errors, `1.53s` avg, `3.50s` P95; note that dashboard rollups use Sentry's span metric sampling/extrapolation, so exact per-case totals come from `eval-results.json`).

![Sentry AI Agents Model Details dashboard](./screenshots/06-ai-agents-models.png)

## Bonus

Inspecting the actual Sentry UI turned up two practical observability catches that I fixed directly in `src/agent/detective.ts`:

1. **Silent `max_steps` failures stay green:** When `v1` exited after hitting `MAX_AGENT_STEPS`, Sentry left `invoke_agent` at `status: ok` (`Issues: 0`). In `v2`, hitting the step ceiling now explicitly calls `agentSpan.setStatus({ code: 2, message: 'max_steps_exceeded' })` and sets `error.type = 'MaxStepsExceededError'` so silent stalls trigger real alerts.
2. **Cached input token rollup on manual parent spans:** Child `gen_ai.chat` spans (auto-instrumented by `openAIIntegration`) captured prompt cache hits (`94K` cached input tokens in the 4-minute eval window), while our manual parent `invoke_agent` span originally showed `0`. I patched `detective.ts` to roll `prompt_tokens_details.cached_tokens` up into `gen_ai.usage.cache_read.input_tokens` on the parent span as well.

Watching a single `200 OK` empty tool response quietly hijack an entire agent run — and seeing Sentry turn that invisible blind loop into a 3-call, 85%-cheaper fix — was the clearest argument for dedicated Agent Tracing I've seen.
