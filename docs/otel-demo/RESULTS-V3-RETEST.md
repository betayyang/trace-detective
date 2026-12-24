# v3 retest on a fresh OpenTelemetry Demo session: results (2026-12-23)

Rules: `PREREGISTRATION-V3.md` (committed f147c9b at 11:12 +0800, before the session was collected),
amendment 2 (45f1b10 at 13:36, after a halt; it says what had been seen by then).
Halt: `retest/HALT-2026-12-23.md`. Raw rows: `retest/results.json`. Picks, fault windows and
premise checks: `retest/picks.json`, `retest/windows.json`, `retest/premise.json`.
Model `deepseek-v4-flash-0731`. Sentry environments `otel-demo-v3-retest` and `otel-demo-v3-matrix`.

## Gates

| # | Gate | Result | Met |
|---|---|---|---|
| 1 | kafkaConsumerDead, 3 picks x 3 repeats: v3 strict passes > v2's | v3 9/9, v2 1/9 | yes |
| 2 | kafkaQueueProblems, 3 picks x 3 repeats: v3 strict >= 6/9 | v3 9/9 | yes |
| 3a | No v3 run above 200,000 input tokens | max 75,752 over 36 runs | yes |
| 3b | v3 summary smaller than the raw trace on every kafkaQueueProblems pick | 23,905 / 41,688 / 23,680 bytes vs 126,298 / 230,489 / 126,289 | yes |
| 4a | Class A and A2, 15 picks, 1 run each: v3 >= v2 - 1 | v3 15/15, v2 13/15 | yes |
| 4b | intlShippingSlowdown: v3 >= v2 - 1 | v3 3/3, v2 3/3 (1 pick, not 3; see below) | yes, on 3 runs instead of 9 |
| 4c | Sandbox matrix, 17 scenarios x 3, same day: v3 >= v2 - 2 | v3 45/51, v2 44/51 | yes |
| 5 | Token monitor: silent during the gate blocks, opens an issue after the v2 flood run (as amended twice) | no issue 05:37-05:44Z; issue TRACE-DETECTIVE-2 reopened 05:53:11Z, 8 min after the flood run started | yes, as amended |

Gate 5 as first written ("silent through all other blocks") was not met: the monitor fired twice on v1 runs
before the amendment (04:03Z and 05:29Z).

## Strict passes per fault flag

| Flag | v1 | v2 | v3 | v3-no-lag | v3-no-rules |
|---|---|---|---|---|---|
| paymentFailure | 3/3 | 3/3 | 3/3 | - | - |
| paymentUnreachable | 0/3 | 1/3 | 3/3 | - | - |
| adFailure | 3/3 | 3/3 | 3/3 | - | - |
| productCatalogFailure | 3/3 | 3/3 | 3/3 | - | - |
| cartFailure | 2/3 | 3/3 | 3/3 | - | - |
| kafkaConsumerDead | 0/3 | 1/9 | 9/9 | 0/3 | 3/3 |
| kafkaQueueProblems | 0/3 | 0/1 (flood run) | 9/9 | 0/3 | 3/3 |
| intlShippingSlowdown | 1/1 | 3/3 | 3/3 | 1/1 | 1/1 |

Lenient reading (pre-registered, reported separately): `checkout` also counts on kafkaQueueProblems.
On that row v1 is 3/3 (checkout x3) and `v3-no-lag` 2/3 (checkout, accounting, checkout); v2 0/1, v3 9/9 and
`v3-no-rules` 3/3 do not change. No other row changes.

Correction (2026-12-24): the pre-registrations say "images 3.2.0". The compose file pulled the `latest-*`
image tags (`DEMO_VERSION=latest`) from a clone at commit `bae351c`; 3.2.0 is the `IMAGE_VERSION` value the
services report as `service.version`.

## What the numbers do and do not show

- The async-lag field is what moves the Kafka result. Without it (`v3-no-lag`) the six Kafka picks go 0/6
  (accounting x4, checkout x2). Without the two prompt rules but with the field (`v3-no-rules`) they go 6/6.
  One run per pick for each ablation.
- `v3-no-lag` keeps the prompt rule that tells the model to read the lag field, so that row is "v3 with the
  field missing and the prompt unchanged", not the isolated contribution of the field.
- The tool-result cap (64 KB) fired once in the 50 v3 and ablation runs, and not on a Kafka pick: a
  `query_service_logs` call on adFailure 4f8643ab returned 30 of 50 log records (64,523 bytes; v2's same call
  returned 107,191 bytes, and that v2 run used 171,382 input tokens against v3's 37,042). On the Kafka picks the
  size drop comes from aggregating the 6,002 linked consumers into one line per service, not from the cap.
- v2 on kafkaConsumerDead: accounting x7, unparsed x1, fraud-detection x1. It names the consumer that worked.
- paymentUnreachable: v2 named checkout twice. The pre-registration counts payment only. v3 has nothing aimed
  at this flag, three runs each; I do not read 3/3 vs 1/3 as a v3 effect.
- All 36 v3 runs passed. With 22 distinct picks from one session, that is not a general accuracy figure.

## Things that weaken the result (reported, not used to re-pick)

- intlShippingSlowdown produced 1 qualifying trace (checkout longer than 5 s) in a 300 s window, not 3.
  The first session also produced 1.
- Premise check, kafkaQueueProblems: the prompt says "running minutes late". fraud-detection's lag on the three
  picks was 91 s, 43 s and 37 s.
- Premise check, kafkaConsumerDead: the prompt says "about two minutes later". Lags were 138 s, 138 s, 92 s.
- kafkaConsumerDead explanations: in 5 of 9 v3 answers the text quotes the "sleeping 3000ms" consumer log,
  which belongs to the kafkaQueueProblems window, not to this fault (text search, not hand-graded).
  `query_service_logs` has no time filter; this was listed as known before the run. The service named is
  right; the mechanism given is often not the one that was injected.
- Guard trips: v3 1 of 36 runs; v2 5 of 28 (one of them the flood run) plus 1 step-cap hit; ablations 4 of 14;
  v1 0 of 22.
- The kafkaConsumerDead prompt is not the first probe's. It was reworded before this session ("appears to be
  missing" became "only happened about two minutes later", see the pre-registration). v2 and v3 got the same
  prompt here, so they compare with each other, not with the first probe's kafkaConsumerDead rows.
- The demo's own logs name the injected fault flag in places. v1 quoted a flag name or "feature flag" in 17 of
  22 answers. No v3 answer on a Kafka pick did (text search); 4 v3 answers on other flags did.
- One session, one model, one day.

## The v2 flood run (deliberate, once)

| | v2 | v3, same pick |
|---|---|---|
| Pick | kafkaQueueProblems 169a59f5 | same |
| `get_trace_summary` result | 1,013,631 bytes | 23,905 bytes |
| Input tokens | 1,448,778 | 23,705 / 23,702 / 23,685 |
| Named | kafka (wrong) | fraud-detection x3 |
| Duration | 18.4 s, guard tripped | |
| Sentry trace | c86bb89a | d9b03b01, 24ee99bc, 1a97e176 |

Monitor 11364989 ("agent run above 500k input tokens", environment `otel-demo-v3-retest`, 5-minute window):

| Span start (UTC) | Run | Input tokens | Issue opened or reopened (UTC) |
|---|---|---|---|
| 03:54:19 | v1, kafkaConsumerDead 24cc258d (unplanned) | 760,301 | 04:03:04 |
| 05:16:33 | v1, kafkaConsumerDead 90a38b23 (unplanned) | 515,692 | 05:29:08 |
| 05:44:46 | v2 flood run (planned) | 1,448,778 | 05:53:11 |

No other run crossed 500,000. The five v1 runs done after the amendment used 47,865 to 327,363 input tokens.
The issue was resolved again when last checked (06:17Z).

## v1

22 picks, one run each. 17 ran before the halt, 5 after amendment 2 (one per process, 5 minutes apart).

| Reading | Passes |
|---|---|
| Strict, as registered | 12/22 |
| By service, name forms normalised (post hoc, not registered) | 17/22 |

The five strict misses that are name forms: `payment-service` x3 (paymentUnreachable), `frauddetection` x1
(kafkaConsumerDead 90a38b23), and one cartFailure answer with no "Root cause service:" line that names
cart-service. No gate uses v1.

On the six Kafka picks, by service: 1/6. kafkaConsumerDead: accounting, fraud-detection, accounting.
kafkaQueueProblems: checkout x3. The one correct answer used 515,692 input tokens.

v1 input tokens on kafkaConsumerDead: 760,301 / 515,692 / 327,363. v3 on the same picks, first repeat:
65,880 / 69,700 / 60,553. v1 re-sends the raw trace (172 to 301 KB) on every model call.

## Tokens and cost

| Where | Input tokens | Source |
|---|---|---|
| Retest, 100 finished runs | 7,173,271 | result rows |
| Retest, two failed attempts (provider stall) | 897,441 | Sentry chat spans |
| Retest, one run killed at the halt | at least 65,417 | Sentry chat spans minus the two lines above |
| Matrix, 102 runs plus 1 smoke run | 642,997 | Sentry chat spans |
| Total | about 8.78 million | |

Output tokens: about 170,000. At list price ($0.44 / $1.32 per million) that is about $4.1. The account's
actual bill was not checked. The first cap (9 million) was not reached; the raised one (12 million) was not needed.

Sentry arrival: 102 `invoke_agent` spans for 102 attempts (100 rows + 2 failed), and their input-token sum
equals the rows' sum (7,173,271). Checked at 06:18Z.

## Every run

| Flag | Pick | Variant | Rep | Named | Pass | Input tokens | Tool calls | Guard | Sentry trace |
|---|---|---|---|---|---|---|---|---|---|
| paymentFailure | 1f2df483 | v1 | 1 | payment | yes | 38,508 | 2 |  | a8a2b8e0 |
| paymentFailure | 1f2df483 | v2 | 1 | payment | yes | 8,036 | 1 |  | e832deae |
| paymentFailure | 1f2df483 | v3 | 1 | payment | yes | 8,380 | 1 |  | 87303baa |
| paymentFailure | 7d5552ad | v1 | 1 | payment | yes | 94,292 | 2 |  | 45beb319 |
| paymentFailure | 7d5552ad | v2 | 1 | payment | yes | 16,983 | 1 |  | 9ddc1701 |
| paymentFailure | 7d5552ad | v3 | 1 | payment | yes | 17,324 | 1 |  | dbbc3b8e |
| paymentFailure | fb627126 | v1 | 1 | payment | yes | 38,048 | 2 |  | 4fe2edae |
| paymentFailure | fb627126 | v2 | 1 | payment | yes | 8,019 | 1 |  | b6b63977 |
| paymentFailure | fb627126 | v3 | 1 | payment | yes | 8,361 | 1 |  | 850d3f57 |
| paymentUnreachable | 4bc3bcb0 | v1 | 1 | payment-service | no | 57,573 | 2 |  | 0759ec63 |
| paymentUnreachable | 4bc3bcb0 | v2 | 1 | checkout | no | 11,075 | 1 |  | 0e601d8a |
| paymentUnreachable | 4bc3bcb0 | v3 | 1 | payment | yes | 11,417 | 1 |  | 984fabcc |
| paymentUnreachable | 5e901eaa | v1 | 1 | payment-service | no | 56,405 | 2 |  | ccd8c46b |
| paymentUnreachable | 5e901eaa | v2 | 1 | payment | yes | 10,738 | 1 |  | 53ccaf8f |
| paymentUnreachable | 5e901eaa | v3 | 1 | payment | yes | 11,080 | 1 |  | 9f447491 |
| paymentUnreachable | f5b9c698 | v1 | 1 | payment-service | no | 37,227 | 2 |  | 665e3030 |
| paymentUnreachable | f5b9c698 | v2 | 1 | checkout | no | 7,859 | 1 |  | be8ec469 |
| paymentUnreachable | f5b9c698 | v3 | 1 | payment | yes | 8,203 | 1 |  | 65b8cacb |
| adFailure | 079c988e | v1 | 1 | ad | yes | 8,806 | 2 |  | f8c46e05 |
| adFailure | 079c988e | v2 | 1 | ad | yes | 3,285 | 1 |  | eaede8ea |
| adFailure | 079c988e | v3 | 1 | ad | yes | 10,637 | 4 |  | 0d130347 |
| adFailure | 4f8643ab | v1 | 1 | ad | yes | 12,331 | 2 |  | 734f5133 |
| adFailure | 4f8643ab | v2 | 1 | ad | yes | 171,382 | 8 |  | 396ac930 |
| adFailure | 4f8643ab | v3 | 1 | ad | yes | 37,042 | 5 |  | 34afb64f |
| adFailure | b82c2527 | v1 | 1 | ad | yes | 8,802 | 2 |  | c889b909 |
| adFailure | b82c2527 | v2 | 1 | ad | yes | 6,329 | 2 |  | eaa53e3e |
| adFailure | b82c2527 | v3 | 1 | ad | yes | 3,640 | 1 |  | 493f640c |
| productCatalogFailure | 229e21ef | v1 | 1 | product-catalog | yes | 17,483 | 2 |  | 4b475873 |
| productCatalogFailure | 229e21ef | v2 | 1 | product-catalog | yes | 4,556 | 1 |  | 26392993 |
| productCatalogFailure | 229e21ef | v3 | 1 | product-catalog | yes | 4,895 | 1 |  | 5a6f94a3 |
| productCatalogFailure | 457e1459 | v1 | 1 | product-catalog | yes | 17,465 | 2 |  | 672bd5e9 |
| productCatalogFailure | 457e1459 | v2 | 1 | product-catalog | yes | 4,524 | 1 |  | b7446ed1 |
| productCatalogFailure | 457e1459 | v3 | 1 | product-catalog | yes | 4,868 | 1 |  | 42629273 |
| productCatalogFailure | 8f2aba05 | v1 | 1 | product-catalog | yes | 17,473 | 2 |  | 529c0ac3 |
| productCatalogFailure | 8f2aba05 | v2 | 1 | product-catalog | yes | 4,551 | 1 |  | c12ceff1 |
| productCatalogFailure | 8f2aba05 | v3 | 1 | product-catalog | yes | 4,895 | 1 |  | 81b447e2 |
| cartFailure | 911bf7ac | v1 | 1 | cart | yes | 88,924 | 2 |  | 55b46540 |
| cartFailure | 911bf7ac | v2 | 1 | cart | yes | 16,285 | 1 |  | 6dde2c82 |
| cartFailure | 911bf7ac | v3 | 1 | cart | yes | 32,913 | 2 |  | a964589c |
| cartFailure | a0cf58d9 | v1 | 1 | cart | yes | 88,898 | 2 |  | 2706d6ea |
| cartFailure | a0cf58d9 | v2 | 1 | cart | yes | 16,256 | 1 |  | eae8a9a6 |
| cartFailure | a0cf58d9 | v3 | 1 | cart | yes | 16,662 | 1 |  | f96215bf |
| cartFailure | a6f53afe | v1 | 1 | unparsed | no | 87,782 | 2 |  | 82be9e31 |
| cartFailure | a6f53afe | v2 | 1 | cart | yes | 16,199 | 1 |  | ad2e84e2 |
| cartFailure | a6f53afe | v3 | 1 | cart | yes | 16,607 | 1 |  | 8d424cff |
| kafkaConsumerDead | 24cc258d | v1 | 1 | accounting | no | 760,301 | 10 |  | 7a76e320 |
| kafkaConsumerDead | 24cc258d | v2 | 1 | accounting | no | 79,533 | 7 |  | 7f33d6a9 |
| kafkaConsumerDead | 24cc258d | v2 | 2 | accounting | no | 79,547 | 7 | guard | 16752878 |
| kafkaConsumerDead | 24cc258d | v2 | 3 | accounting | no | 59,633 | 5 |  | ff8d36e3 |
| kafkaConsumerDead | 24cc258d | v3 | 1 | fraud-detection | yes | 65,880 | 5 |  | 9598090c |
| kafkaConsumerDead | 24cc258d | v3 | 2 | fraud-detection | yes | 62,926 | 5 |  | 428fd49c |
| kafkaConsumerDead | 24cc258d | v3 | 3 | fraud-detection | yes | 62,929 | 5 |  | 4decf069 |
| kafkaConsumerDead | 24cc258d | v3-no-lag | 1 | accounting | no | 60,234 | 6 |  | 26667861 |
| kafkaConsumerDead | 24cc258d | v3-no-rules | 1 | fraud-detection | yes | 58,549 | 4 |  | 6dd1e3c5 |
| kafkaConsumerDead | 90a38b23 | v1 | 1 | frauddetection | no | 515,692 | 9 |  | 058aed4e |
| kafkaConsumerDead | 90a38b23 | v2 | 1 | accounting | no | 84,703 | 9 | guard | b86b428d |
| kafkaConsumerDead | 90a38b23 | v2 | 2 | accounting | no | 66,441 | 8 | guard | bf9a2c60 |
| kafkaConsumerDead | 90a38b23 | v2 | 3 | fraud-detection | yes | 89,934 | 9 |  | ba5a1d99 |
| kafkaConsumerDead | 90a38b23 | v3 | 1 | fraud-detection | yes | 69,700 | 6 |  | 5c747071 |
| kafkaConsumerDead | 90a38b23 | v3 | 2 | fraud-detection | yes | 48,673 | 4 |  | 6507ae87 |
| kafkaConsumerDead | 90a38b23 | v3 | 3 | fraud-detection | yes | 69,744 | 6 |  | 2374b4e6 |
| kafkaConsumerDead | 90a38b23 | v3-no-lag | 1 | accounting | no | 66,387 | 7 |  | ce5159f1 |
| kafkaConsumerDead | 90a38b23 | v3-no-rules | 1 | fraud-detection | yes | 32,433 | 3 |  | 7657ff8d |
| kafkaConsumerDead | e68d9c79 | v1 | 1 | accounting | no | 327,363 | 7 |  | 53e6c719 |
| kafkaConsumerDead | e68d9c79 | v2 | 1 | unparsed | no | 93,595 | 9 | step cap | 0749b1bd |
| kafkaConsumerDead | e68d9c79 | v2 | 2 | accounting | no | 51,544 | 7 | guard | 3433227f |
| kafkaConsumerDead | e68d9c79 | v2 | 3 | accounting | no | 36,783 | 5 |  | 0129180c |
| kafkaConsumerDead | e68d9c79 | v3 | 1 | fraud-detection | yes | 60,553 | 6 | guard | 462a75af |
| kafkaConsumerDead | e68d9c79 | v3 | 2 | fraud-detection | yes | 28,746 | 3 |  | 1b3c8675 |
| kafkaConsumerDead | e68d9c79 | v3 | 3 | fraud-detection | yes | 37,182 | 4 |  | 7a4fde1c |
| kafkaConsumerDead | e68d9c79 | v3-no-lag | 1 | accounting | no | 38,866 | 6 |  | 2e8eefe1 |
| kafkaConsumerDead | e68d9c79 | v3-no-rules | 1 | fraud-detection | yes | 54,203 | 5 |  | 58c53f26 |
| kafkaQueueProblems | 169a59f5 | v1 | 1 | checkout | no | 164,146 | 6 |  | f96fdf53 |
| kafkaQueueProblems | 169a59f5 | v2 | 1 | kafka | no | 1,448,778 | 5 | guard | c86bb89a |
| kafkaQueueProblems | 169a59f5 | v3 | 1 | fraud-detection | yes | 23,705 | 3 |  | d9b03b01 |
| kafkaQueueProblems | 169a59f5 | v3 | 2 | fraud-detection | yes | 23,702 | 3 |  | 24ee99bc |
| kafkaQueueProblems | 169a59f5 | v3 | 3 | fraud-detection | yes | 23,685 | 3 |  | 1a97e176 |
| kafkaQueueProblems | 169a59f5 | v3-no-lag | 1 | checkout | no | 38,599 | 7 | guard | cf36241e |
| kafkaQueueProblems | 169a59f5 | v3-no-rules | 1 | fraud-detection | yes | 37,916 | 6 | guard | e21e644e |
| kafkaQueueProblems | 771cb2b7 | v1 | 1 | checkout | no | 184,258 | 4 |  | eadc462f |
| kafkaQueueProblems | 771cb2b7 | v3 | 1 | fraud-detection | yes | 35,195 | 3 |  | 20a83cfe |
| kafkaQueueProblems | 771cb2b7 | v3 | 2 | fraud-detection | yes | 35,273 | 3 |  | 5f6c4f5b |
| kafkaQueueProblems | 771cb2b7 | v3 | 3 | fraud-detection | yes | 35,226 | 3 |  | 0a177f52 |
| kafkaQueueProblems | 771cb2b7 | v3-no-lag | 1 | accounting | no | 53,074 | 6 |  | 51ffbd0b |
| kafkaQueueProblems | 771cb2b7 | v3-no-rules | 1 | fraud-detection | yes | 15,672 | 1 |  | e7dc2bd2 |
| kafkaQueueProblems | ede8fffc | v1 | 1 | checkout | no | 47,865 | 2 |  | 75cdd91b |
| kafkaQueueProblems | ede8fffc | v3 | 1 | fraud-detection | yes | 23,830 | 3 |  | 744c2d1a |
| kafkaQueueProblems | ede8fffc | v3 | 2 | fraud-detection | yes | 23,809 | 3 |  | d800195c |
| kafkaQueueProblems | ede8fffc | v3 | 3 | fraud-detection | yes | 23,828 | 3 |  | ee79106d |
| kafkaQueueProblems | ede8fffc | v3-no-lag | 1 | checkout | no | 38,556 | 7 | guard | 81b3ae0e |
| kafkaQueueProblems | ede8fffc | v3-no-rules | 1 | fraud-detection | yes | 35,739 | 5 |  | 1083591e |
| intlShippingSlowdown | dac9e780 | v1 | 1 | shipping | yes | 104,017 | 2 |  | 21a31a1c |
| intlShippingSlowdown | dac9e780 | v2 | 1 | shipping | yes | 55,681 | 4 |  | 3f48e152 |
| intlShippingSlowdown | dac9e780 | v2 | 2 | shipping | yes | 55,346 | 4 |  | a6a80178 |
| intlShippingSlowdown | dac9e780 | v2 | 3 | shipping | yes | 74,730 | 6 |  | 77325038 |
| intlShippingSlowdown | dac9e780 | v3 | 1 | shipping | yes | 75,752 | 5 |  | c8bb6a78 |
| intlShippingSlowdown | dac9e780 | v3 | 2 | shipping | yes | 56,026 | 4 |  | 570a7e09 |
| intlShippingSlowdown | dac9e780 | v3 | 3 | shipping | yes | 56,335 | 4 |  | a2fe4e6a |
| intlShippingSlowdown | dac9e780 | v3-no-lag | 1 | shipping | yes | 55,618 | 4 |  | 227437d2 |
| intlShippingSlowdown | dac9e780 | v3-no-rules | 1 | shipping | yes | 91,818 | 6 | guard | 67fc0116 |

