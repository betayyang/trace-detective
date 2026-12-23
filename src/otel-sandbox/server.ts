import 'dotenv/config';
import express, { type Request, type Response } from 'express';
import {
  SCENARIOS,
  createSandboxRuntime,
  scenariosForSuite,
  getScenarioGroundTruth,
  triggerScenario,
} from './scenarios.js';
import { TraceStore } from './store.js';
import { importOtlpFiles } from '../otel-demo/import-otlp.js';

const PORT = Number(process.env.SANDBOX_PORT || 4100);
const store = new TraceStore();
const runtime = createSandboxRuntime(store);

const app = express();
app.use(express.json());

app.get('/health', (_req: Request, res: Response) => {
  res.json({
    ok: true,
    service: 'otel-sandbox',
    port: PORT,
    scenarioCount: SCENARIOS.length,
    storedTraces: store.listTraceIds().length,
  });
});

app.get('/scenarios', (req: Request, res: Response) => {
  // Default stays "core" so the demo UI keeps showing the original 12
  const suiteParam = String(req.query.suite || 'core');
  const suite = suiteParam === 'heldout' || suiteParam === 'all' ? suiteParam : 'core';
  res.json({
    scenarios: scenariosForSuite(suite).map((s) => ({ ...s.metadata, suite: s.metadata.suite ?? 'core' })),
  });
});

app.get('/api/eval/ground-truth/:id', (req: Request, res: Response) => {
  const gt = getScenarioGroundTruth(String(req.params.id));
  if (!gt) {
    res.status(404).json({ error: 'Scenario not found' });
    return;
  }
  res.json(gt);
});

app.post('/scenarios/:id/trigger', async (req: Request, res: Response) => {
  try {
    const result = await triggerScenario(runtime, String(req.params.id));
    res.json(result);
  } catch (err) {
    res.status(404).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.get('/api/traces', (_req: Request, res: Response) => {
  res.json({ traces: store.listTraces() });
});

app.get('/api/traces/search', (req: Request, res: Response) => {
  const attrKey = String(req.query.attrKey || '').trim();
  const attrValue = String(req.query.attrValue || '').trim();
  if (!attrKey || !attrValue) {
    res.status(400).json({ error: 'attrKey and attrValue query params are required' });
    return;
  }
  const matches = store.findRelatedTracesByAttribute(attrKey, attrValue);
  res.json({ attrKey, attrValue, matches });
});

app.get('/api/traces/:traceId', (req: Request, res: Response) => {
  const traceId = String(req.params.traceId);
  const raw = store.getRawTrace(traceId);
  if (!raw) {
    res.status(404).json({ error: `Trace not found: ${traceId}` });
    return;
  }
  res.json({
    traceId,
    spanCount: raw.length,
    spans: raw,
  });
});

app.get('/api/traces/:traceId/summary', (req: Request, res: Response) => {
  const traceId = String(req.params.traceId);
  // ?asyncAudit=fanout,lag is opt-in (v3); without it the response is what v1/v2 were evaluated on.
  const audit = String(req.query.asyncAudit ?? '').split(',');
  const summary = store.getTraceSummary(
    traceId,
    audit.includes('fanout') ? { fanout: true, lag: audit.includes('lag') } : undefined,
  );
  if (!summary) {
    res.status(404).json({ error: `Trace not found: ${traceId}` });
    return;
  }
  res.json(summary);
});

app.get('/api/traces/:traceId/completeness', (req: Request, res: Response) => {
  const traceId = String(req.params.traceId);
  const report = store.inspectTraceCompleteness(traceId);
  if (!report) {
    res.status(404).json({ error: `Trace not found: ${traceId}` });
    return;
  }
  res.json(report);
});

app.get('/api/traces/:traceId/spans/:spanId', (req: Request, res: Response) => {
  const traceId = String(req.params.traceId);
  const spanId = String(req.params.spanId);
  const span = store.getSpanDetail(traceId, spanId);
  if (!span) {
    res.status(404).json({ error: `Span not found: ${spanId} in trace ${traceId}` });
    return;
  }
  res.json(span);
});

app.get('/api/logs', (req: Request, res: Response) => {
  const logs = store.queryLogs({
    service: req.query.service ? String(req.query.service) : undefined,
    traceId: req.query.traceId ? String(req.query.traceId) : undefined,
    orderId: req.query.orderId ? String(req.query.orderId) : undefined,
    level: req.query.level ? String(req.query.level) : undefined,
    limit: req.query.limit ? Number(req.query.limit) : undefined,
  });
  res.json({ count: logs.length, logs });
});

app.post('/api/reset', (_req: Request, res: Response) => {
  store.clear();
  res.json({ ok: true });
});

// Probe only: load OpenTelemetry Demo telemetry exported by the collector file exporter.
app.post('/api/import-otlp', (req: Request, res: Response) => {
  const { tracesPath, logsPath, fromMs, toMs } = req.body ?? {};
  try {
    res.json(importOtlpFiles(store, String(tracesPath), String(logsPath), { fromMs, toMs }));
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.listen(PORT, () => {
  console.log(`[otel-sandbox] listening on http://localhost:${PORT} (${SCENARIOS.length} scenarios loaded, NO Sentry in this process)`);
});
