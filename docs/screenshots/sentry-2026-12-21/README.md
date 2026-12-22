# Sentry screenshots — eval matrix, 2026-12-21

All Explore views use the **shared-store matrix run** in environment `eval-matrix`,
window **2026-12-21 08:15–09:15 UTC** (1 hour). That window also contains one aborted
dry run at 08:20 UTC, so every Explore query appends `!trace:06839e8634114f4496634ce48efd74c8`.
With that exclusion the counts match the local results exactly (420 `invoke_agent` spans,
60 per variant).

01 and 03 count **agent turns** (one `gen_ai.invoke_agent` span each); 02 counts **tool calls**
(`gen_ai.execute_tool` spans). Neither is per scenario run like the replay page.

| File | What it shows | Query |
|---|---|---|
| `01-explore-variants-tokens-latency.png` | avg input tokens and p50 latency per variant | `span.op:gen_ai.invoke_agent`, grouped by `gen_ai.agent.name` |
| `02-explore-empty-results-by-variant.png` | tool calls that returned 0 rows, per variant | `span.op:gen_ai.execute_tool tags[tool.result_count,number]:0` |
| `03-explore-guard-or-step-cap-by-variant.png` | turns where the empty-loop guard tripped or the step cap was hit (7/5/5/4/4/2) | `span.op:gen_ai.invoke_agent (tags[guardrail.empty_tool_loop_tripped,boolean]:true OR tags[trace_detective.max_steps_exceeded,boolean]:true)` |
| `04-h4-v2-trace-issues-0.png` | held-out H4 (`heldout-orphan-refund-message-id`), v2, repeat 1: failed (strict and lenient), guard tripped, 11.31 s, 21 spans, **0 Issues**. The wrong answer left no error behind | trace `1340513a7b8949f8a1212bc9a252b67f` |
| `05-monitor-fired-issue.png` | the metric monitor on query 03 firing: issue TRACE-DETECTIVE-1 opened at 10:10 UTC | monitor: spans, `count(span.duration)`, 5-min interval, above 0 |
| `06-agents-overview-v1-vs-v2.png` | AI Agents overview, agent filter `TraceDetective-v1` (top) and `TraceDetective-v2` (bottom): 60 agent turns each; 359 vs 125 tool calls. Ignore the cost widget (Sentry's estimate, not list price) | AI Agents overview (`/explore/agents/`), env `eval-matrix`, **08:21–09:15 UTC** |
| `07-conversation-v1-dec20-25-guesses.png` | Conversations timeline of the **first run (Dec 20)**, not the matrix: v1 on `broken-async-inventory-deadlock`, 8 LLM calls, 26 tool calls (25 `query_service_logs`, 18 of them 21 B = empty), 37K tokens (input + output), 13.50 s, Errors 0 | env `local-dev`, conversation `eval_mxvowla3-broken-async-inventory-deadlock-v1`, trace `caccabbf754641878db90d141ba40abd` |
| `08-conversation-compaction-vs-none.png` | Conversations timeline, `multi-turn-checkout-then-refund` repeat 1: v2 (top, 8.5K tokens) vs `v2-no-compaction` (bottom, 10.1K). Turn 2's first model call: 1.7K vs 2.6K | conversations `mx_mxx0ipsg-r1-multi-turn-checkout-then-refund-v2` and `…-v2-no-compaction`, env `eval-matrix` |

About the monitor (05): it was created **after** the matrix runs, so it never saw them. It was
verified with a separate smoke run (environment `alert-smoke`, H4 × v2 × 3 at ~10:04 UTC; the
guard tripped in 2 of 3). Replayed against the matrix runs, this condition is high-precision,
low-recall: 73–80 % of flagged runs were wrong answers, but it caught only 34–35 % of the wrong
answers (shared and isolated runs, disputed HMAC scenario excluded). The 09:20–09:40 hump in the
chart is the store-isolation run, recorded before the monitor existed.

In the Sentry UI the boolean filters show up as `guardrail.empty_tool_loop_tripped is true`;
to type them in by hand, use the `tags[…,boolean]:true` form above. Plain `attr:true` matches nothing.

06–08: the AI Agents pages count the same spans; with the window starting at 08:21 the stray
08:20 trace is outside it, so no exclusion is needed. The Conversations view shows **total** tokens
(input + output); the article's per-run figures are input tokens.

01–05 captured at 2x (2048 px wide); 06–08 at 2x, cropped to the panel (about 1840 px wide).
