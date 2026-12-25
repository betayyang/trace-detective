# Sentry screenshot: the loop monitor on 2026-12-22

Taken from the Sentry UI on 2026-12-25 at a 1180 x 760 viewport, cropped to 1174 x 558 (1x).

| File | What it shows | Where |
|---|---|---|
| `12-loop-monitor-dec22-13-15utc.png` | Monitor "agent loop guard tripped or step cap hit" from 13:00 to 15:00 UTC on 2026-12-22. One spike just before 14:00 (the v2 `kafkaConsumerDead` run that started at 13:50:00), issue TRACE-DETECTIVE-1 last opened at 1:54 PM for 5 minutes with 1 open period, and a flat line after it. The 1,094,292-token run started at 14:22:19 and does not appear, because its span carries neither attribute the query looks for | monitor 11342256, no environment filter, time range `start=2026-12-22T13:00:00&end=2026-12-22T15:00:00&utc=true` |

The open periods of both monitors are also in `../../alert-backtest/sentry-export.json` under `monitors`.

## Copies used in the post

The post embeds copies uploaded to dev.to, so the images do not depend on a branch of this repository.
Each copy has the same pixel size as the file here.

| File in `docs/` | Uploaded copy (`https://dev-to-uploads.s3.us-east-2.amazonaws.com/uploads/articles/…`) |
|---|---|
| `screenshots/sentry-2026-12-23/09-flood-run-trace.png` | `su8s3rcfjiq8217jvxhr.png` |
| `screenshots/sentry-2026-12-21/07-conversation-v1-dec20-25-guesses.png` | `o2m58x7dkvcxs71qogv1.png` |
| `screenshots/sentry-2026-12-21/01-explore-variants-tokens-latency.png` | `s12uxwbohr0ppf9ow9tl.png` |
| `screenshots/sentry-2026-12-21/05-monitor-fired-issue.png` | `2f1nvhpkx84wr5c38ndn.png` |
| `screenshots/sentry-2026-12-25/12-loop-monitor-dec22-13-15utc.png` | `hf08pvm30kk9s9l4bek9.png` |
| `screenshots/sentry-2026-12-23/10-token-monitor-issue.png` | `pvc06i0ogrt280ihjsq1.png` |
| `screenshots/sentry-2026-12-21/06-agents-overview-v1-vs-v2.png` | `m1vvngv03oz62tj683d5.png` |
| `cover-backtest.png` | `s3ir3zks00uabztzrxtt.png` |
