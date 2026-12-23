# TraceDetective — ablation + held-out matrix

- **Generated**: 2026-12-23T03:24:09.406Z
- **Started**: 2026-12-23T03:14:59.858Z
- **Model**: deepseek-v4-flash-0731
- **Base URL**: https://dashscope-intl.aliyuncs.com/compatible-mode/v1
- **Suite**: all
- **Repeats**: 3
- **Store isolation**: per repeat (all scenarios of a repeat share one sandbox)
- **Git commit**: f147c9b

> **How to read the ablation rows.** v2-no-integrity and v2-no-correlation keep the v2 protocol prompt, which still
> tells the model to use the removed field / tool. Those rows measure "v2 with that piece missing and the prompt
> unchanged", not the isolated net contribution of the piece.

## Suite: core (12 scenarios × 3 repeats)

| Variant | Accuracy, lenient | Accuracy, strict | Per repeat (lenient / strict) | Avg input tok | Avg tool calls | Empty results / run | p50 ms | p95 ms | Step-cap hits | Guard trips | Errors |
| :--- | ---: | ---: | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| v2 | 36/36 (100.0%) | 33/36 (91.7%) | 12 / 11 of 12, 12 / 11 of 12, 12 / 11 of 12 | 5306 | 2.1 | 0.0 | 4860 | 6811 | 0 | 0 | 0 |
| v3 | 36/36 (100.0%) | 33/36 (91.7%) | 12 / 11 of 12, 12 / 11 of 12, 12 / 11 of 12 | 5910 | 2.1 | 0.0 | 4522 | 6674 | 0 | 0 | 0 |

### Per scenario (strict passes out of 3; "lenient N" shown only where it differs)

| Scenario | Class | Expected | v2 | v3 |
| :--- | :--- | :--- | :---: | :---: |
| missing-span-payment-timeout | missing-span | `payment-service` | 3/3 | 3/3 |
| missing-span-fraud-503 | missing-span | `fraud-service` | 3/3 | 3/3 |
| missing-span-tax-rate-limit | missing-span | `tax-service` | 3/3 | 3/3 |
| broken-async-inventory-deadlock | broken-async | `inventory-worker` | 3/3 | 3/3 |
| broken-async-webhook-retry-storm | broken-async | `webhook-worker` | 3/3 | 3/3 |
| broken-async-email-poison-pill | broken-async | `notification-worker` | 3/3 | 3/3 |
| multi-turn-checkout-then-refund | multi-turn | `refund-service` | 3/3 | 3/3 |
| multi-turn-latency-drilldown | multi-turn | `inventory-service` | 3/3 | 3/3 |
| multi-turn-cross-trace-switch | multi-turn | `payment-service` | 0/3, lenient 3 (shipping-service→client) | 0/3, lenient 3 (shipping-service→client) |
| healthy-checkout | healthy | `none` | 3/3 | 3/3 |
| client-400-validation | healthy | `client` | 3/3 | 3/3 |
| cache-miss-fallback-ok | healthy | `none` | 3/3 | 3/3 |

Lenient = the original scoring: an accepted service named anywhere in the answer counts. Strict = the parsed
"Suspected root cause service" must equal an accepted service. Held-out scenarios are always scored strictly.
Every strict FAIL must be read by hand before it is reported: the parser can misread free-form answers.

## Suite: heldout (5 scenarios × 3 repeats)

| Variant | Accuracy, lenient | Accuracy, strict | Per repeat (lenient / strict) | Avg input tok | Avg tool calls | Empty results / run | p50 ms | p95 ms | Step-cap hits | Guard trips | Errors |
| :--- | ---: | ---: | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| v2 | 11/15 (73.3%) | 11/15 (73.3%) | 3 / 3 of 5, 4 / 4 of 5, 4 / 4 of 5 | 7391 | 4.0 | 1.5 | 6629 | 9435 | 0 | 3 | 0 |
| v3 | 12/15 (80.0%) | 12/15 (80.0%) | 4 / 4 of 5, 4 / 4 of 5, 4 / 4 of 5 | 7964 | 4.1 | 1.8 | 6213 | 11119 | 0 | 2 | 0 |

### Per scenario (strict passes out of 3; "lenient N" shown only where it differs)

| Scenario | Class | Expected | v2 | v3 |
| :--- | :--- | :--- | :---: | :---: |
| heldout-healthy-sampled-gap | healthy | `none` | 2/3 (recommendation-service) | 3/3 |
| heldout-linked-ledger-422 † | async-linked | `ledger-worker` | 3/3 | 3/3 |
| heldout-invoice-render-local-work | local-work | `order-service` | 3/3 | 3/3 |
| heldout-orphan-refund-message-id † | broken-async | `refund-worker` | 0/3 (refund-service) | 0/3 (refund-service) |
| heldout-dangling-child-payment | missing-span | `payment-service` | 3/3 | 3/3 |

† Co-designed with the detector before the freeze — not an independent held-out probe.

Lenient = the original scoring: an accepted service named anywhere in the answer counts. Strict = the parsed
"Suspected root cause service" must equal an accepted service. Held-out scenarios are always scored strictly.
Every strict FAIL must be read by hand before it is reported: the parser can misread free-form answers.
