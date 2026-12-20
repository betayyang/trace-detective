# TraceDetective Evaluation Summary

- **Generated**: 2026-12-20T10:18:02.517Z
- **Model**: `deepseek-v4-flash-0731`
- **Cases**: 12

## Aggregate Comparison (v1 Before vs v2 After)

| Metric | v1 (Before) | v2 (After) | Delta |
| :--- | ---: | ---: | ---: |
| Root-cause accuracy | 6/12 (50%) | 12/12 (100%) | +50.0 pp |
| Avg input tokens / case | 22891 | 5010 | -78% |
| Avg output tokens / case | 1119 | 520 | -54% |
| Avg tool payload bytes | 16528 B | 2631 B | -84% |
| Avg latency | 8994 ms | 5199 ms | -3795 ms |
| P95 latency | 15607 ms | 7482 ms | -8125 ms |
| Total est. cost (USD) | $0.0883 | $0.0221 | $-0.0662 |

## Per-Scenario Results

| Scenario | Class | Expected | v1 | v1 In Tok | v2 | v2 In Tok |
| :--- | :--- | :--- | :---: | ---: | :---: | ---: |
| missing-span-payment-timeout | missing-span | `payment-service` | FAIL | 10256 | PASS | 4851 |
| missing-span-fraud-503 | missing-span | `fraud-service` | FAIL | 10005 | PASS | 4638 |
| missing-span-tax-rate-limit | missing-span | `tax-service` | FAIL | 6797 | PASS | 4723 |
| broken-async-inventory-deadlock | broken-async | `inventory-worker` | FAIL | 35717 | PASS | 5310 |
| broken-async-webhook-retry-storm | broken-async | `webhook-worker` | PASS | 26010 | PASS | 4887 |
| broken-async-email-poison-pill | broken-async | `notification-worker` | FAIL | 19289 | PASS | 4906 |
| multi-turn-checkout-then-refund | multi-turn | `refund-service` | FAIL | 66055 | PASS | 7849 |
| multi-turn-latency-drilldown | multi-turn | `inventory-service` | PASS | 37700 | PASS | 7232 |
| multi-turn-cross-trace-switch | multi-turn | `payment-service` | PASS | 51558 | PASS | 7208 |
| healthy-checkout | healthy | `none` | PASS | 5072 | PASS | 3003 |
| client-400-validation | healthy | `client` | PASS | 2728 | PASS | 2718 |
| cache-miss-fallback-ok | healthy | `none` | PASS | 3510 | PASS | 2793 |
