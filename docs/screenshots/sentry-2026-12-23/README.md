# Sentry screenshots: OpenTelemetry Demo probe and v3 retest, 2026-12-22/23

800 px wide (1x), taken from the Sentry UI at an 800 x 760 viewport.

| File | What it shows | Where |
|---|---|---|
| `09-flood-run-trace.png` | The first 1.09M-token run (v2, `kafkaQueueProblems`, 2026-12-22 14:22 UTC): 4 LLM calls, `Errors 0`, `Issues 0`, 10.84 s. The selected `get_trace_summary` span took 30 ms; attribute filter `result_bytes` shows `tool.result_bytes = 1014341`. Sentry's own "Result Size" for the span reads 32.8 kB | trace `b66ad822e9dc496599e0309a0cf9b906`, environment `otel-demo-probe`, Agent Activity tab |
| `10-token-monitor-issue.png` | Monitor "agent run above 500k input tokens" on 2026-12-23, 03:00-07:00 UTC: three spikes (two unplanned v1 runs, one deliberate v2 run) and issue TRACE-DETECTIVE-2 with 3 open periods | monitor 11364989, environment `otel-demo-v3-retest`; query `span.op:gen_ai.invoke_agent gen_ai.usage.input_tokens:>500000`, count above 0, 5-minute interval |
| `11-conversation-v1-dec20-top.png` | The top 1,340 px of `../sentry-2026-12-21/07-conversation-v1-dec20-25-guesses.png` (the Dec 20 v1 run in the Conversations view), cropped for the article's opening. 1836 px wide (2x); nothing else changed | same source as `07` |
