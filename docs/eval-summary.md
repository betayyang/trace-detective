# TraceDetective Evaluation Summary

- **Generated**: 2026-12-20T09:21:34.158Z
- **Model**: `deepseek-v4-flash-0731`
- **Cases**: 12

## Aggregate Comparison (v1 Before vs v2 After)

| Metric | v1 (Before) | v2 (After) | Delta |
| :--- | ---: | ---: | ---: |
| Root-cause accuracy | 9/12 (75%) | 12/12 (100%) | +25.0 pp |
| Avg input tokens / case | 19638 | 9337 | -52% |
| Avg output tokens / case | 1001 | 1259 | 26% |
| Avg tool payload bytes | 16312 B | 4914 B | -70% |
| Avg latency | 9320 ms | 9498 ms | 178 ms |
| P95 latency | 20199 ms | 14673 ms | -5526 ms |
| Total est. cost (USD) | $0.0762 | $0.0442 | $-0.0320 |

## Per-Scenario Results

| Scenario | Class | Expected | v1 | v1 Culprit | v1 In Tok | v2 | v2 Culprit | v2 In Tok |
| :--- | :--- | :--- | :---: | :--- | ---: | :---: | :--- | ---: |
| missing-span-payment-timeout | missing-span | `payment-service` | PASS | `payment-service` | 8880 | PASS | `payment-service` | 9254 |
| missing-span-fraud-503 | missing-span | `fraud-service` | PASS | `fraud-service` | 3637 | PASS | `fraud-service` | 5471 |
| missing-span-tax-rate-limit | missing-span | `tax-service` | PASS | `tax-service` | 6964 | PASS | `tax-service` | 8625 |
| broken-async-inventory-deadlock | broken-async | `inventory-worker` | FAIL | `inventory-service` | 17895 | PASS | `inventory-worker` | 8618 |
| broken-async-webhook-retry-storm | broken-async | `webhook-worker` | FAIL | `unknown` | 22923 | PASS | `webhook-worker` | 7898 |
| broken-async-email-poison-pill | broken-async | `notification-worker` | FAIL | `order-service` | 18622 | PASS | `notification-worker` | 7855 |
| multi-turn-checkout-then-refund | multi-turn | `refund-service` | PASS | `payment-service → refund-service` | 37576 | PASS | `payment-service → refund-service` | 17746 |
| multi-turn-latency-drilldown | multi-turn | `inventory-service` | PASS | `search-service → inventory-service` | 46363 | PASS | `search-service → inventory-service` | 12025 |
| multi-turn-cross-trace-switch | multi-turn | `payment-service` | PASS | `shipping-service → payment-service` | 58206 | PASS | `shipping-service → none` | 16849 |
| healthy-checkout | healthy | `none` | PASS | `none` | 5039 | PASS | `none` | 7922 |
| client-400-validation | healthy | `client` | PASS | `client` | 2718 | PASS | `none` | 2787 |
| cache-miss-fallback-ok | healthy | `none` | PASS | `none` | 6832 | PASS | `none` | 6997 |
