# TraceDetective — ablation + held-out matrix

- **Generated**: 2026-12-21T09:32:18.970Z
- **Started**: 2026-12-21T09:15:42.319Z
- **Model**: deepseek-v4-flash-0731
- **Base URL**: https://dashscope-intl.aliyuncs.com/compatible-mode/v1
- **Suite**: all
- **Repeats**: 3
- **Store isolation**: per scenario (only the diagnosed scenario is in the sandbox)
- **Git commit**: e521a08

> **How to read the ablation rows.** v2-no-integrity and v2-no-correlation keep the v2 protocol prompt, which still
> tells the model to use the removed field / tool. Those rows measure "v2 with that piece missing and the prompt
> unchanged", not the isolated net contribution of the piece.

## Suite: core (12 scenarios × 3 repeats)

| Variant | Accuracy, lenient | Accuracy, strict | Per repeat (lenient / strict) | Avg input tok | Avg tool calls | Empty results / run | p50 ms | p95 ms | Step-cap hits | Guard trips | Errors |
| :--- | ---: | ---: | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| v1 | 17/36 (47.2%) | 17/36 (47.2%) | 6 / 6 of 12, 5 / 5 of 12, 6 / 6 of 12 | 19733 | 7.0 | 5.1 | 8183 | 15564 | 2 | 0 | 0 |
| v2 | 34/36 (94.4%) | 33/36 (91.7%) | 11 / 11 of 12, 12 / 11 of 12, 11 / 11 of 12 | 5301 | 2.1 | 0.0 | 5041 | 8110 | 0 | 0 | 0 |
| v2-no-correlation | 30/36 (83.3%) | 27/36 (75.0%) | 10 / 9 of 12, 10 / 9 of 12, 10 / 9 of 12 | 5185 | 2.5 | 0.5 | 5673 | 9168 | 0 | 6 | 0 |

### Per scenario (strict passes out of 3; "lenient N" shown only where it differs)

| Scenario | Class | Expected | v1 | v2 | v2-no-correlation |
| :--- | :--- | :--- | :---: | :---: | :---: |
| missing-span-payment-timeout | missing-span | `payment-service` | 0/3 (order-service) | 3/3 | 3/3 |
| missing-span-fraud-503 | missing-span | `fraud-service` | 0/3 (order-service) | 3/3 | 3/3 |
| missing-span-tax-rate-limit | missing-span | `tax-service` | 0/3 (order-service; cart-service) | 3/3 | 3/3 |
| broken-async-inventory-deadlock | broken-async | `inventory-worker` | 0/3 (unknown; stock-service) | 3/3 | 2/3 (order-service) |
| broken-async-webhook-retry-storm | broken-async | `webhook-worker` | 1/3 (unknown; order-service) | 3/3 | 0/3 (order-service) |
| broken-async-email-poison-pill | broken-async | `notification-worker` | 0/3 (order-service) | 3/3 | 1/3 (order-service) |
| multi-turn-checkout-then-refund | multi-turn | `refund-service` | 1/3 (payment-service→refund-service) | 3/3 | 3/3 |
| multi-turn-latency-drilldown | multi-turn | `inventory-service` | 3/3 | 3/3 | 3/3 |
| multi-turn-cross-trace-switch | multi-turn | `payment-service` | 3/3 | 0/3, lenient 1 (shipping-service→client) | 0/3, lenient 3 (shipping-service→client; shipping-service→none) |
| healthy-checkout | healthy | `none` | 3/3 | 3/3 | 3/3 |
| client-400-validation | healthy | `client` | 3/3 | 3/3 | 3/3 |
| cache-miss-fallback-ok | healthy | `none` | 3/3 | 3/3 | 3/3 |

Lenient = the original scoring: an accepted service named anywhere in the answer counts. Strict = the parsed
"Suspected root cause service" must equal an accepted service. Held-out scenarios are always scored strictly.
Every strict FAIL must be read by hand before it is reported: the parser can misread free-form answers.

## Suite: heldout (5 scenarios × 3 repeats)

| Variant | Accuracy, lenient | Accuracy, strict | Per repeat (lenient / strict) | Avg input tok | Avg tool calls | Empty results / run | p50 ms | p95 ms | Step-cap hits | Guard trips | Errors |
| :--- | ---: | ---: | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| v1 | 10/15 (66.7%) | 10/15 (66.7%) | 3 / 3 of 5, 3 / 3 of 5, 4 / 4 of 5 | 9740 | 5.3 | 3.8 | 6060 | 12695 | 1 | 0 | 0 |
| v2 | 12/15 (80.0%) | 12/15 (80.0%) | 4 / 4 of 5, 4 / 4 of 5, 4 / 4 of 5 | 6773 | 3.7 | 1.3 | 6140 | 11166 | 0 | 4 | 0 |
| v2-no-correlation | 14/15 (93.3%) | 14/15 (93.3%) | 5 / 5 of 5, 5 / 5 of 5, 4 / 4 of 5 | 4913 | 2.8 | 0.7 | 5070 | 8169 | 0 | 2 | 0 |

### Per scenario (strict passes out of 3; "lenient N" shown only where it differs)

| Scenario | Class | Expected | v1 | v2 | v2-no-correlation |
| :--- | :--- | :--- | :---: | :---: | :---: |
| heldout-healthy-sampled-gap | healthy | `none` | 2/3 (api-gateway) | 3/3 | 3/3 |
| heldout-linked-ledger-422 † | async-linked | `ledger-worker` | 0/3 (unknown; ledger-service) | 3/3 | 3/3 |
| heldout-invoice-render-local-work | local-work | `order-service` | 3/3 | 3/3 | 3/3 |
| heldout-orphan-refund-message-id † | broken-async | `refund-worker` | 2/3 (order-service) | 0/3 (refund-service) | 2/3 (refund-service) |
| heldout-dangling-child-payment | missing-span | `payment-service` | 3/3 | 3/3 | 3/3 |

† Co-designed with the detector before the freeze — not an independent held-out probe.

Lenient = the original scoring: an accepted service named anywhere in the answer counts. Strict = the parsed
"Suspected root cause service" must equal an accepted service. Held-out scenarios are always scored strictly.
Every strict FAIL must be read by hand before it is reported: the parser can misread free-form answers.
