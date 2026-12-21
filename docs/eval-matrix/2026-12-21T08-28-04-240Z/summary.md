# TraceDetective — ablation + held-out matrix

- **Generated**: 2026-12-21T09:09:56.521Z
- **Started**: 2026-12-21T08:28:04.240Z
- **Model**: deepseek-v4-flash-0731
- **Base URL**: https://dashscope-intl.aliyuncs.com/compatible-mode/v1
- **Suite**: all
- **Repeats**: 3
- **Git commit**: bf91583

> **How to read the ablation rows.** v2-no-integrity and v2-no-correlation keep the v2 protocol prompt, which still
> tells the model to use the removed field / tool. Those rows measure "v2 with that piece missing and the prompt
> unchanged", not the isolated net contribution of the piece.

## Suite: core (12 scenarios × 3 repeats)

| Variant | Accuracy, lenient | Accuracy, strict | Per repeat (lenient / strict) | Avg input tok | Avg tool calls | Empty results / run | p50 ms | p95 ms | Step-cap hits | Guard trips | Errors |
| :--- | ---: | ---: | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| v1 | 17/36 (47.2%) | 16/36 (44.4%) | 6 / 6 of 12, 6 / 5 of 12, 5 / 5 of 12 | 20737 | 7.6 | 4.9 | 8778 | 15287 | 4 | 0 | 0 |
| v2 | 36/36 (100.0%) | 33/36 (91.7%) | 12 / 11 of 12, 12 / 11 of 12, 12 / 11 of 12 | 5150 | 2.1 | 0.0 | 5318 | 8053 | 0 | 0 | 0 |
| v2-no-integrity | 32/36 (88.9%) | 29/36 (80.6%) | 10 / 9 of 12, 12 / 11 of 12, 10 / 9 of 12 | 4785 | 1.8 | 0.0 | 6042 | 8610 | 0 | 0 | 0 |
| v2-no-correlation | 32/36 (88.9%) | 29/36 (80.6%) | 10 / 9 of 12, 12 / 11 of 12, 10 / 9 of 12 | 5554 | 2.7 | 0.5 | 5871 | 12345 | 1 | 5 | 0 |
| v2-no-protocol | 32/36 (88.9%) | 30/36 (83.3%) | 11 / 10 of 12, 11 / 10 of 12, 10 / 10 of 12 | 8837 | 5.8 | 1.5 | 7204 | 15138 | 0 | 5 | 0 |
| v2-no-compaction | 36/36 (100.0%) | 32/36 (88.9%) | 12 / 10 of 12, 12 / 11 of 12, 12 / 11 of 12 | 5713 | 2.2 | 0.0 | 5484 | 7822 | 0 | 0 | 0 |
| v2-no-guard | 36/36 (100.0%) | 33/36 (91.7%) | 12 / 11 of 12, 12 / 11 of 12, 12 / 11 of 12 | 5431 | 2.2 | 0.0 | 5497 | 7673 | 0 | 0 | 0 |

### Per scenario (strict passes out of 3; "lenient N" shown only where it differs)

| Scenario | Class | Expected | v1 | v2 | v2-no-integrity | v2-no-correlation | v2-no-protocol | v2-no-compaction | v2-no-guard |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| missing-span-payment-timeout | missing-span | `payment-service` | 0/3, lenient 1 (order-service) | 3/3 | 2/3 (order-service) | 3/3 | 1/3 (order-service; payment-service) | 3/3 | 3/3 |
| missing-span-fraud-503 | missing-span | `fraud-service` | 0/3 (order-service) | 3/3 | 1/3 (order-service) | 3/3 | 2/3 (order-service) | 3/3 | 3/3 |
| missing-span-tax-rate-limit | missing-span | `tax-service` | 0/3 (order-service) | 3/3 | 2/3 (order-service) | 2/3 (order-service) | 2/3 (order-service) | 3/3 | 3/3 |
| broken-async-inventory-deadlock | broken-async | `inventory-worker` | 0/3 (unknown; stock-service) | 3/3 | 3/3 | 2/3 (order-service) | 3/3 | 3/3 | 3/3 |
| broken-async-webhook-retry-storm | broken-async | `webhook-worker` | 0/3 (unknown) | 3/3 | 3/3 | 2/3 (unknown) | 3/3 | 3/3 | 3/3 |
| broken-async-email-poison-pill | broken-async | `notification-worker` | 0/3 (order-service) | 3/3 | 3/3 | 2/3 (order-service) | 3/3 | 3/3 | 3/3 |
| multi-turn-checkout-then-refund | multi-turn | `refund-service` | 1/3 (payment-service→refund-service) | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| multi-turn-latency-drilldown | multi-turn | `inventory-service` | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| multi-turn-cross-trace-switch | multi-turn | `payment-service` | 3/3 | 0/3, lenient 3 (shipping-service→client) | 0/3, lenient 3 (shipping-service→client) | 0/3, lenient 3 (shipping-service→client) | 1/3, lenient 3 (shipping-service→none) | 0/3, lenient 3 (shipping-service→client; shipping-service→none) | 0/3, lenient 3 (shipping-service→client) |
| healthy-checkout | healthy | `none` | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| client-400-validation | healthy | `client` | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 2/3, lenient 3 (order-service) | 3/3 |
| cache-miss-fallback-ok | healthy | `none` | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |

Lenient = the original scoring: an accepted service named anywhere in the answer counts. Strict = the parsed
"Suspected root cause service" must equal an accepted service. Held-out scenarios are always scored strictly.
Every strict FAIL must be read by hand before it is reported: the parser can misread free-form answers.

## Suite: heldout (5 scenarios × 3 repeats)

| Variant | Accuracy, lenient | Accuracy, strict | Per repeat (lenient / strict) | Avg input tok | Avg tool calls | Empty results / run | p50 ms | p95 ms | Step-cap hits | Guard trips | Errors |
| :--- | ---: | ---: | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| v1 | 9/15 (60.0%) | 9/15 (60.0%) | 3 / 3 of 5, 3 / 3 of 5, 3 / 3 of 5 | 11075 | 5.7 | 2.9 | 6271 | 18138 | 1 | 0 | 0 |
| v2 | 12/15 (80.0%) | 12/15 (80.0%) | 4 / 4 of 5, 4 / 4 of 5, 4 / 4 of 5 | 6777 | 3.7 | 1.3 | 7505 | 11842 | 0 | 4 | 0 |
| v2-no-integrity | 11/15 (73.3%) | 11/15 (73.3%) | 3 / 3 of 5, 4 / 4 of 5, 4 / 4 of 5 | 5017 | 2.5 | 0.7 | 3946 | 13126 | 0 | 2 | 0 |
| v2-no-correlation | 14/15 (93.3%) | 14/15 (93.3%) | 5 / 5 of 5, 5 / 5 of 5, 4 / 4 of 5 | 6967 | 3.3 | 0.7 | 6275 | 12629 | 0 | 0 | 0 |
| v2-no-protocol | 13/15 (86.7%) | 13/15 (86.7%) | 5 / 5 of 5, 4 / 4 of 5, 4 / 4 of 5 | 7823 | 5.9 | 1.7 | 7758 | 13335 | 0 | 2 | 0 |
| v2-no-compaction | 12/15 (80.0%) | 12/15 (80.0%) | 4 / 4 of 5, 4 / 4 of 5, 4 / 4 of 5 | 6811 | 3.6 | 1.3 | 6714 | 9918 | 0 | 4 | 0 |
| v2-no-guard | 11/15 (73.3%) | 11/15 (73.3%) | 3 / 3 of 5, 5 / 5 of 5, 3 / 3 of 5 | 8116 | 4.1 | 1.6 | 8495 | 12728 | 0 | 0 | 0 |

### Per scenario (strict passes out of 3; "lenient N" shown only where it differs)

| Scenario | Class | Expected | v1 | v2 | v2-no-integrity | v2-no-correlation | v2-no-protocol | v2-no-compaction | v2-no-guard |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| heldout-healthy-sampled-gap | healthy | `none` | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 1/3 (recommendation-service; catalog-service) |
| heldout-linked-ledger-422 † | async-linked | `ledger-worker` | 0/3 (ledger-service) | 3/3 | 2/3 (payment-service) | 3/3 | 1/3 (payment-service) | 3/3 | 3/3 |
| heldout-invoice-render-local-work | local-work | `order-service` | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |
| heldout-orphan-refund-message-id † | broken-async | `refund-worker` | 0/3 (refund-service; unknown) | 0/3 (refund-service) | 0/3 (refund-service) | 2/3 (refund-service) | 3/3 | 0/3 (refund-service) | 1/3 (refund-service) |
| heldout-dangling-child-payment | missing-span | `payment-service` | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 | 3/3 |

† Co-designed with the detector before the freeze — not an independent held-out probe.

Lenient = the original scoring: an accepted service named anywhere in the answer counts. Strict = the parsed
"Suspected root cause service" must equal an accepted service. Held-out scenarios are always scored strictly.
Every strict FAIL must be read by hand before it is reported: the parser can misread free-form answers.
