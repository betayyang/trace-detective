# TraceDetective

An OpenTelemetry root-cause diagnosis AI agent instrumented with **Sentry Agent Tracing (`@sentry/node` v11)** — built for the [DEV.to Sentry Agent Tracing Challenge](https://dev.to/challenges/sentry-2026-12-02).

> *Observability for an Observability Agent:* We run a real OpenTelemetry microservice sandbox, ask an open-weight AI agent (`deepseek-v4-flash-0731` via Alibaba Cloud Model Studio's OpenAI-compatible API) to diagnose subtle distributed-tracing failures, and use Sentry's **AI Agents**, **AI Spans**, and **Conversations** views to catch where the agent confidently blamed the wrong service and burned unnecessary tokens.

## Architecture

Two intentionally isolated Node.js processes prevent OpenTelemetry `TracerProvider` collisions:

1. **`otel-sandbox` (port `4100`)** — Pure `@opentelemetry/sdk-trace-node` microservice simulator (`api-gateway`, `order-service`, `payment-service`, `inventory-worker`, `refund-service`, `webhook-worker`, etc.) exporting real spans to an in-memory OTLP store with **no Sentry SDK loaded**.
2. **`agent-server` (port `4200`)** — Initializes `@sentry/node` v11 (`tracesSampleRate: 1.0`) first via `--import ./src/agent/instrument.ts`, runs `TraceDetective-v1` (Before) vs `TraceDetective-v2` (After), tracks multi-turn sessions with `Sentry.setConversationId()`, and serves the interactive comparison Web UI.

## Three Core Failure Classes (12 Benchmark Scenarios)

| Class | Failure Mechanism | Why v1 Fails (All HTTP 200 Tool Responses!) | How v2 Fixes It |
| :--- | :--- | :--- | :--- |
| **A · Missing Span** | Tail sampler drops a failing downstream span (`payment-service`, `fraud-service`, `tax-service`) | `get_trace` returns `200 OK`; v1 blames the innocent parent `order-service` | `inspect_trace_completeness` flags unexplained time black holes and correlates `query_service_logs` by `order.id` |
| **B · Broken Async** | Producer drops W3C `traceparent`; consumer runs in a disconnected orphan trace | Primary trace looks completely green (`0` errors) | `find_related_traces("order.id", ...)` discovers the orphan error trace |
| **C · Multi-Turn Conversations** | Two verbose traces investigated inside one conversation session | Raw OTLP JSON bloats prompt tokens and risks cross-trace contamination | Compact span summary (`-70%+` bytes), prior-turn tool output compaction, and explicit active `trace_id` anchoring |
| **D · Healthy Controls** | Healthy checkout, client `400` validation, graceful cache-miss fallback | Verifies the agent doesn't hallucinate outages | Distinguishes expected behavior from real backend failures |

## Quick Start

```bash
npm install
cp .env.example .env
# Fill SENTRY_DSN and DASHSCOPE_API_KEY in .env

# 1. Verify available open-weight models + send 1 smoke trace to Sentry
npm run check-env

# 2. Run both isolated processes (sandbox :4100 + agent UI :4200)
npm run dev

# 3. Quick single run: v1 vs v2 on the 12 core scenarios
#    (saves docs/eval-results.json, eval-summary.md, replay-single-run.json)
npm run eval

# 4. Full matrix: 7 variants (v1, v2, five leave-one-out ablations) × 17 scenarios
#    (12 core + 5 held-out) × 3 repeats, lenient and strict scoring side by side
#    (saves docs/eval-matrix/<timestamp>/results.json + summary.md)
npm run eval:matrix -- --suite all --repeats 3
#    store-isolation sensitivity check: reset the sandbox before every scenario
npm run eval:matrix -- --suite all --repeats 3 --variants v1,v2,v2-no-correlation --reset-per-scenario

# 5. Build the replay data from matrix runs (needs `npm run dev`), then bundle the static site
npm run replay:matrix -- --matrix docs/eval-matrix/<run-a> --matrix docs/eval-matrix/<run-b>
npm run export-replay
```

## Verification & Tests

```bash
npm run typecheck
npm test
```

## Alert Backtest (on branch [`otel-demo-v3`](https://github.com/betayyang/trace-detective/tree/otel-demo-v3))

Two Sentry metric monitors watch the agent span. On branch `otel-demo-v3` (`git checkout otel-demo-v3`), `npm run alert:backtest` joins the trace ids each monitor's query matched in Sentry to runs whose answers are already scored, and reports how often a flagged run was wrong and how many wrong answers were flagged, on the scenarios in this repo and on the OpenTelemetry Demo's faults. It reads only committed files and needs no keys.

- Results: [`docs/alert-backtest/RESULTS.md`](https://github.com/betayyang/trace-detective/blob/otel-demo-v3/docs/alert-backtest/RESULTS.md)
- Input exported from Sentry: [`docs/alert-backtest/sentry-export.json`](https://github.com/betayyang/trace-detective/blob/otel-demo-v3/docs/alert-backtest/sentry-export.json)
- Script: [`src/eval/alert-backtest.ts`](https://github.com/betayyang/trace-detective/blob/otel-demo-v3/src/eval/alert-backtest.ts)
- Long-form write-up: [`docs/article-long-version.md`](https://github.com/betayyang/trace-detective/blob/otel-demo-v3/docs/article-long-version.md)

## Sentry Agent Tracing Hierarchy

Every request produces a clean sibling waterfall under `gen_ai.invoke_agent`:

```text
HTTP POST /api/compare
└── invoke_agent TraceDetective-v2 (gen_ai.invoke_agent)
    ├── chat deepseek-v4-flash-0731 (gen_ai.chat)  # auto-instrumented by openAIIntegration
    ├── execute_tool get_trace_summary (gen_ai.execute_tool)
    ├── execute_tool inspect_trace_completeness (gen_ai.execute_tool)
    ├── chat deepseek-v4-flash-0731 (gen_ai.chat)
    ├── execute_tool query_service_logs (gen_ai.execute_tool)
    └── chat deepseek-v4-flash-0731 (gen_ai.chat)
```

Multi-turn follow-ups share the same `gen_ai.conversation.id` via `Sentry.setConversationId(sessionId)`.
