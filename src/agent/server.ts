import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type Request, type Response } from 'express';
import { SENTRY_ENABLED } from './instrument.js';
import { DEFAULT_BASE_URL, DEFAULT_MODEL, resetSession, runDiagnosis } from './detective.js';
import { SANDBOX_BASE_URL } from './tools.js';
import type {
  DiagnoseRequest,
  ServiceLog,
  StoredSpan,
  TraceCompletenessReport,
  TraceSummary,
  WaterfallPayload,
} from '../shared/types.js';

const PORT = Number(process.env.AGENT_PORT || 4200);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(__dirname, '../web');

const app = express();
app.use(express.json({ limit: '1mb' }));
app.use(express.static(WEB_DIR));

async function proxyJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Sandbox ${res.status}: ${text.slice(0, 300)}`);
  }
  return JSON.parse(text) as T;
}

app.get('/api/health', async (_req: Request, res: Response) => {
  let sandboxOk = false;
  let storedTraces = 0;
  try {
    const sb = await proxyJson<{ ok: boolean; storedTraces: number }>(`${SANDBOX_BASE_URL}/health`);
    sandboxOk = Boolean(sb.ok);
    storedTraces = sb.storedTraces ?? 0;
  } catch {
    sandboxOk = false;
  }

  res.json({
    ok: true,
    service: 'agent-server',
    port: PORT,
    sentryEnabled: SENTRY_ENABLED,
    dashscopeConfigured: Boolean(process.env.DASHSCOPE_API_KEY?.trim()),
    model: process.env.MODEL_NAME || DEFAULT_MODEL,
    baseUrl: process.env.DASHSCOPE_BASE_URL || DEFAULT_BASE_URL,
    enableThinking: process.env.ENABLE_THINKING === 'true',
    sandboxUrl: SANDBOX_BASE_URL,
    sandboxOk,
    storedTraces,
  });
});

app.get('/api/scenarios', async (_req: Request, res: Response) => {
  try {
    const data = await proxyJson(`${SANDBOX_BASE_URL}/scenarios`);
    res.json(data);
  } catch (err) {
    res.status(502).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/scenarios/:id/trigger', async (req: Request, res: Response) => {
  try {
    const data = await proxyJson(`${SANDBOX_BASE_URL}/scenarios/${encodeURIComponent(String(req.params.id))}/trigger`, {
      method: 'POST',
    });
    res.json(data);
  } catch (err) {
    res.status(502).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.get('/api/traces/:traceId/waterfall', async (req: Request, res: Response) => {
  const traceId = String(req.params.traceId);
  const secondaryTraceId = req.query.secondaryTraceId ? String(req.query.secondaryTraceId) : undefined;
  const orderId = req.query.orderId ? String(req.query.orderId) : undefined;

  try {
    const [rawRes, summary, completeness] = await Promise.all([
      proxyJson<{ spans: StoredSpan[] }>(`${SANDBOX_BASE_URL}/api/traces/${encodeURIComponent(traceId)}`),
      proxyJson<TraceSummary>(`${SANDBOX_BASE_URL}/api/traces/${encodeURIComponent(traceId)}/summary`),
      proxyJson<TraceCompletenessReport>(`${SANDBOX_BASE_URL}/api/traces/${encodeURIComponent(traceId)}/completeness`),
    ]);

    const relatedIds = new Set<string>();
    if (secondaryTraceId && secondaryTraceId !== traceId) relatedIds.add(secondaryTraceId);

    const lookupOrderId = orderId || summary.businessKeys['order.id'];
    if (lookupOrderId) {
      const searchRes = await proxyJson<{ matches: Array<{ traceId: string; isAsyncOrphan: boolean }> }>(
        `${SANDBOX_BASE_URL}/api/traces/search?attrKey=order.id&attrValue=${encodeURIComponent(lookupOrderId)}`,
      );
      for (const m of searchRes.matches) {
        if (m.traceId !== traceId) relatedIds.add(m.traceId);
      }
    }

    // An orphan consumer may carry only the message id (no order.id), so also follow
    // messaging.message.id from the primary trace's PRODUCER spans.
    const messageIds = new Set(
      rawRes.spans
        .filter((s) => s.kind === 'PRODUCER' && s.attributes['messaging.message.id'] != null)
        .map((s) => String(s.attributes['messaging.message.id'])),
    );
    for (const msgId of messageIds) {
      const searchRes = await proxyJson<{ matches: Array<{ traceId: string }> }>(
        `${SANDBOX_BASE_URL}/api/traces/search?attrKey=messaging.message.id&attrValue=${encodeURIComponent(msgId)}`,
      );
      for (const m of searchRes.matches) {
        if (m.traceId !== traceId) relatedIds.add(m.traceId);
      }
    }

    const relatedTraces = await Promise.all(
      Array.from(relatedIds).map(async (relId) => {
        const [relRaw, relSummary] = await Promise.all([
          proxyJson<{ spans: StoredSpan[] }>(`${SANDBOX_BASE_URL}/api/traces/${encodeURIComponent(relId)}`),
          proxyJson<TraceSummary>(`${SANDBOX_BASE_URL}/api/traces/${encodeURIComponent(relId)}/summary`),
        ]);
        const isAsyncOrphan = relRaw.spans.some((s) => !s.parentSpanId && s.kind === 'CONSUMER');
        return {
          traceId: relId,
          spans: relRaw.spans,
          summary: relSummary,
          isAsyncOrphan,
        };
      }),
    );

    const logRes = lookupOrderId
      ? await proxyJson<{ logs: ServiceLog[] }>(
          `${SANDBOX_BASE_URL}/api/logs?orderId=${encodeURIComponent(lookupOrderId)}`,
        )
      : await proxyJson<{ logs: ServiceLog[] }>(
          `${SANDBOX_BASE_URL}/api/logs?traceId=${encodeURIComponent(traceId)}`,
        );

    const payload: WaterfallPayload = {
      primaryTrace: {
        traceId,
        spans: rawRes.spans,
        summary,
        completeness,
        rawBytes: Buffer.byteLength(JSON.stringify({ traceId, spans: rawRes.spans }), 'utf8'),
        summaryBytes: Buffer.byteLength(JSON.stringify(summary), 'utf8'),
      },
      relatedTraces,
      logs: logRes.logs,
    };

    res.json(payload);
  } catch (err) {
    res.status(502).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/diagnose', async (req: Request, res: Response) => {
  try {
    const body = req.body as DiagnoseRequest;
    if (!body.sessionId || !body.mode || !body.message) {
      res.status(400).json({ error: 'sessionId, mode ("v1" | "v2"), and message are required.' });
      return;
    }
    const result = await runDiagnosis(body);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/compare', async (req: Request, res: Response) => {
  try {
    const { sessionId, message, traceId, orderId, resetBefore } = req.body as {
      sessionId: string;
      message: string;
      traceId?: string;
      orderId?: string;
      resetBefore?: boolean;
    };
    if (!sessionId || !message) {
      res.status(400).json({ error: 'sessionId and message are required.' });
      return;
    }
    if (resetBefore) {
      resetSession(sessionId);
    }

    // Run sequentially so Sentry conversations and DashScope rate limits remain clean
    const v1 = await runDiagnosis({ sessionId: `${sessionId}-v1`, mode: 'v1', message, traceId, orderId });
    const v2 = await runDiagnosis({ sessionId: `${sessionId}-v2`, mode: 'v2', message, traceId, orderId });
    res.json({ v1, v2 });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/sessions/:sessionId/reset', (req: Request, res: Response) => {
  const sid = String(req.params.sessionId);
  resetSession(sid);
  resetSession(`${sid}-v1`);
  resetSession(`${sid}-v2`);
  res.json({ ok: true });
});

app.get('/', (_req: Request, res: Response) => {
  res.sendFile(path.join(WEB_DIR, 'index.html'));
});

app.listen(PORT, () => {
  console.log(`[agent-server] listening on http://localhost:${PORT} (model=${process.env.MODEL_NAME || DEFAULT_MODEL}, sentry=${SENTRY_ENABLED})`);
});
