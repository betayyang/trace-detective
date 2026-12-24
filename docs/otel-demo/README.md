# OpenTelemetry Demo probe

The agent run against the fault flags that ship with the
[OpenTelemetry Demo](https://github.com/open-telemetry/opentelemetry-demo). Read in this order:

| File | What it is |
|---|---|
| `PREREGISTRATION.md`, `RESULTS.md` | First attempt, 2026-12-22. Gate not met. |
| `V3-PROBE.md` | The fix (`v3`) tried on the first session's six Kafka traces. In-sample, exploratory. |
| `PREREGISTRATION-V3.md`, `RESULTS-V3-RETEST.md` | Retest on a fresh session, 2026-12-23, with two amendments. |
| `retest/HALT-2026-12-23.md` | Why the retest stopped half-way and how it resumed. |
| `retest/results.json`, `results.json` | Every run, with the full answer and Sentry trace id. |

## Running it

Needs Docker. The collected telemetry (about 0.5 GB per session) is not in the repository.

1. Clone the Demo. Copy `demo-overrides/compose.probe.yaml` into its root and
   `demo-overrides/otelcol-config-extras.yml` over `src/otel-collector/otelcol-config-extras.yml`.
   The collector then also writes `traces.jsonl` and `logs.jsonl` to `../out` next to the clone.
2. Collect a session (about 40 minutes):
   `OTEL_DEMO_DIR=<clone> OTEL_DEMO_OUT=<clone>/../out python3 drive_v3.py <run dir>`
3. Pick traces: `python3 pick_traces_v3.py <run dir>/traces.jsonl <run dir>`, then
   `python3 retest/split_picks.py <run dir>`.
4. Start the sandbox with enough heap for the import:
   `NODE_OPTIONS=--max-old-space-size=7168 npx tsx src/otel-sandbox/server.ts`
5. Run the blocks: `RUN_DIR=<run dir> docs/otel-demo/retest/run_gate_blocks.sh`

A v1 run on a large trace can use more than 700,000 input tokens. Read the halt note before running v1.
