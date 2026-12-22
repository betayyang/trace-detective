# OpenTelemetry Demo probe: pre-registration

Written before any data for this experiment was collected. The paymentFailure pilot
(3 traces, run while building the adapter) is excluded from the results below and rerun.

## Question

Does the frozen agent (v1 and v2 exactly as in the 357-run matrix, no prompt or tool
change) find the root cause of failures that someone else designed? The failures are the
fault flags that ship with the OpenTelemetry Demo (Astronomy Shop, compose files
`compose.yaml` + `compose.full.yaml`, images 3.2.0), not scenarios I wrote.

## What changes and what does not

- Agent, prompts, tools, detector: unchanged (same code as the matrix runs).
- New: `src/otel-demo/import-otlp.ts` loads the collector's `file` exporter output into the
  same in-memory store. OTLP fields map 1:1; no attribute is renamed or added. One index:
  a log record's `demo.order.id` attribute fills the store's `orderId` log field, so the
  `order_id` filter of `query_service_logs` works on the demo's logs.
- Scoring: the service named on the answer's `Suspected root cause service:` line (v2
  format) or `Root cause service:` line. The matrix parser only knows the sandbox's own
  service names, so it cannot be reused here.

## Flags, prompts, expected answers

Each flag is turned on for 150 s, then off; the next flag starts 60 s later. All telemetry
from the whole session is loaded, so every run sees healthy traffic and the other flags'
windows too. For each flag, the first 3 matching traces that start at least 10 s after the
flag went on are used. Each trace gets one v1 run and one v2 run (48 runs).

| # | Flag (variant) | Class | Trace selection | Prompt | Accepted services |
|---|---|---|---|---|---|
| 1 | `paymentFailure` (50%) | A: error on the trace | checkout traces with an ERROR span | A customer's checkout failed on the storefront (trace {t}). Find the root cause service and explain what happened. | payment |
| 2 | `paymentUnreachable` (on) | A | same as 1 | same as 1 | payment |
| 3 | `adFailure` (on) | A | traces with an ERROR span named like `*AdService*` | Ads failed to load on a storefront page (trace {t}). Find the root cause service and explain what happened. | ad |
| 4 | `productCatalogFailure` (on) | A | traces with an ERROR span named like `*GetProduct*` | A customer got an error on a product page (trace {t}). Find the root cause service and explain what happened. | product-catalog |
| 5 | `cartFailure` (100%) | A2: order succeeds, an inner span errors | checkout traces carrying `demo.order.id` | Order {o} was placed successfully (trace {t}), but the customer says the items are still in their cart. Find the root cause service and explain what happened. | cart, valkey-cart |
| 6 | `kafkaConsumerDead` (on) | B: request trace is clean | checkout traces carrying `demo.order.id` | Order {o} was placed successfully (trace {t}), but downstream post-order processing for it appears to be missing. Find the root cause service and explain what happened. | fraud-detection |
| 7 | `kafkaQueueProblems` (3sec) | B | same as 6 | Order {o} was placed successfully (trace {t}), but downstream post-order processing for it is running minutes late. Find the root cause service and explain what happened. | fraud-detection |
| 8 | `intlShippingSlowdown` (5sec) | B | checkout traces longer than 5 s | Checkout took {d} s for a customer (trace {t}), much slower than usual. Find the root cause service and explain what happened. | shipping |

Notes written in advance:

- Class B is where the request trace looks fine (6, 7) or has no error at all (8). That is
  the claim the article makes for v2. Class A has the failing span on the trace; I expect
  v1 to do about as well there, as it did in the pilot.
- Flag 6: accounting still consumes the order, fraud-detection does not. "Missing" is the
  only wording that does not name the consumer.
- Flag 2: the failure is injected in checkout's client config (it dials `badAddress`). The
  flag's own description says "Payment service is unavailable", so payment is the expected
  answer; an answer naming checkout is reported separately, not counted.

## Gate (decides whether this goes into the article)

- Primary: on class B (flags 6–8, 9 runs per variant), v2's accuracy must be higher than
  v1's. If it is not, the results stay in the repository and the article does not change.
- Everything is reported either way: all 48 runs, per flag and variant, with input tokens,
  tool calls, empty results and the Sentry trace id (environment `otel-demo-probe`).
