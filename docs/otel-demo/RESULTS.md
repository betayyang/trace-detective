# OpenTelemetry Demo probe: results (2026-12-22)

Pre-registration: `PREREGISTRATION.md` (commit f638c4e, written before data collection).
Raw rows: `results.json` (36 rows; full answers and Sentry trace ids, environment `otel-demo-probe`).

## Deviations from the pre-registration

- `productCatalogFailure`: never fired. Its flagd targeting rule returns `off` on both branches,
  and the driver only changed `defaultVariant`. Excluded; 0 traces matched.
- `paymentFailure`: 2 matching traces in the window (rule says first 3), `intlShippingSlowdown`: 1.
  No replacement traces were picked.
- 6 runs (`kafkaQueueProblems` traces 2–3, `intlShippingSlowdown`) failed with model API
  `429 Allocated quota exceeded`, right after one v2 run used 1,094,292 input tokens. Not rerun.
- Design flaw found afterwards: all telemetry from the session is loaded, and fraud-detection
  re-subscribes once `kafkaConsumerDead` is off, so the "missing" orders were in fact consumed
  later. The prompt's "missing" was wrong for the loaded data; "late" would have been accurate.

## Results (strict: the named service must be in the accepted set)

| Flag | Class | v1 | v2 | Avg input tokens v1 → v2 |
|---|---|---|---|---|
| paymentFailure | A | 2/2 | 2/2 | 57,029 → 10,956 |
| paymentUnreachable | A | 1/3 | 2/3 | 49,282 → 15,236 |
| adFailure | A | 3/3 | 3/3 | 11,194 → 5,967 |
| cartFailure | A2 | 3/3 | 3/3 | 61,079 → 11,981 |
| kafkaConsumerDead | B | 0/3 | 0/3 | 254,737 → 78,085 |
| kafkaQueueProblems | B | 0/1 (2 errors) | 0/1 (2 errors) | 49,644 → 1,094,292 |
| intlShippingSlowdown | B | — (1 error) | — (1 error) | — |

- Class A (errors on the trace): v1 9/11, v2 10/11; v2 uses 75% fewer input tokens (43,520 → 11,042).
- Class B (request trace clean): v1 0/4, v2 0/4. Both blamed `checkout` or `accounting`
  (one v1 answer: `kafka-consumer`). v2 read the accounting consumer's 14.6 s lag as the cause.

## Gate

Not met: on class B, v2 is not more accurate than v1 (0/4 vs 0/4 on the runs that completed).
Per the pre-registration, the article does not change.

Update (2026-12-24): the article now reports this result as it is, gate not met, together with
the fix and retest that followed (`RESULTS-V3-RETEST.md`).
