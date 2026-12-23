import * as Sentry from '@sentry/node';
import type OpenAI from 'openai';
import type { AgentFeatures, ToolCallRecord } from '../shared/types.js';

export const SANDBOX_BASE_URL = `http://localhost:${process.env.SANDBOX_PORT || 4100}`;
const MAX_SPAN_RESULT_BYTES = 32 * 1024;

export type ToolDefinition = OpenAI.Chat.Completions.ChatCompletionTool;

export const V1_TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'get_trace',
      description: 'Fetch the full raw OpenTelemetry trace JSON by trace_id.',
      parameters: {
        type: 'object',
        properties: {
          trace_id: { type: 'string', description: 'The OpenTelemetry trace ID to inspect.' },
        },
        required: ['trace_id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'query_service_logs',
      description: 'Query recent service logs filtered by service name or trace_id.',
      parameters: {
        type: 'object',
        properties: {
          service: { type: 'string', description: 'Optional microservice name (e.g. order-service, payment-service).' },
          trace_id: { type: 'string', description: 'Optional OpenTelemetry trace ID.' },
        },
      },
    },
  },
];

export const V2_TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'get_trace_summary',
      description:
        'Fetch a compact projected OpenTelemetry trace summary (strips noisy K8s/SDK metadata) WITH built-in integrity audit flags: integrity.isComplete, unexplainedGapMs, gapParentService, brokenAsyncOrderIds, and warnings.',
      parameters: {
        type: 'object',
        properties: {
          trace_id: { type: 'string', description: 'The OpenTelemetry trace ID to summarize and audit.' },
        },
        required: ['trace_id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'find_related_traces',
      description: 'Search across ALL stored traces by a business correlation key (such as order.id) to find disconnected async orphan traces where traceparent was dropped.',
      parameters: {
        type: 'object',
        properties: {
          attr_key: { type: 'string', description: 'Attribute key to search, usually "order.id".' },
          attr_value: { type: 'string', description: 'Attribute value to match (e.g. "ord_1001_234").' },
        },
        required: ['attr_key', 'attr_value'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_span_detail',
      description: 'Fetch full attributes and events for a single span on demand (only when the summary is insufficient).',
      parameters: {
        type: 'object',
        properties: {
          trace_id: { type: 'string', description: 'The trace ID containing the span.' },
          span_id: { type: 'string', description: 'The specific span ID to drill into.' },
        },
        required: ['trace_id', 'span_id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'query_service_logs',
      description: 'Query microservice logs filtered by service, trace_id, order_id (correlates across dropped/missing spans and uninjected loggers!), or level.',
      parameters: {
        type: 'object',
        properties: {
          service: { type: 'string', description: 'Optional microservice name.' },
          trace_id: { type: 'string', description: 'Optional trace ID.' },
          order_id: { type: 'string', description: 'Optional business order ID to correlate dropped spans or orphan async traces.' },
          level: { type: 'string', enum: ['INFO', 'WARN', 'ERROR'], description: 'Optional log level filter.' },
        },
      },
    },
  },
];

export function getToolDefinitions(features: AgentFeatures): ToolDefinition[] {
  if (features.traceTool === 'raw') return V1_TOOL_DEFINITIONS;
  if (features.correlationTools) return V2_TOOL_DEFINITIONS;
  // Ablation: summary tools without cross-trace search or order_id/level log filters
  const v1Logs = V1_TOOL_DEFINITIONS.find((d) => d.function.name === 'query_service_logs')!;
  return V2_TOOL_DEFINITIONS.filter((d) => d.function.name !== 'find_related_traces').map((d) =>
    d.function.name === 'query_service_logs' ? v1Logs : d,
  );
}

/**
 * How many records a tool returned (log lines, related traces, spans), or undefined
 * when the payload has no countable collection. A 200 OK with count 0 is the
 * "empty success" that never shows up as a Tool Error.
 */
export function countToolResult(content: string): number | undefined {
  try {
    const parsed = JSON.parse(content) as Record<string, unknown>;
    if (Array.isArray(parsed.logs)) return parsed.logs.length;
    if (Array.isArray(parsed.matches)) return parsed.matches.length;
    if (Array.isArray(parsed.spans)) return parsed.spans.length;
    if (typeof parsed.count === 'number') return parsed.count;
  } catch {
    // non-JSON payload
  }
  return undefined;
}

/**
 * v3: keep a tool result under `capBytes` and still hand the model valid JSON.
 * The largest top-level array is shortened (so result counts stay meaningful) and a `_truncated`
 * note says how many items were dropped. capBytes = 0 (v1/v2) returns the result untouched.
 */
export function capToolResult(result: unknown, capBytes: number): { content: string; originalBytes?: number } {
  const content = JSON.stringify(result);
  const originalBytes = Buffer.byteLength(content, 'utf8');
  if (!capBytes || originalBytes <= capBytes) return { content };
  const note = (extra: Record<string, unknown>) => ({
    originalBytes,
    capBytes,
    hint: 'Result was too large and has been trimmed. Narrow the query (service, level, order_id, trace_id) instead of repeating it.',
    ...extra,
  });
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    const obj = result as Record<string, unknown>;
    const arrays = Object.entries(obj).filter(([, v]) => Array.isArray(v)) as Array<[string, unknown[]]>;
    arrays.sort((a, b) => JSON.stringify(b[1]).length - JSON.stringify(a[1]).length);
    const field = arrays[0]?.[0];
    if (field) {
      const items = arrays[0][1];
      let lo = 0;
      let hi = items.length;
      const build = (n: number) =>
        JSON.stringify({ ...obj, [field]: items.slice(0, n), _truncated: note({ field, returned: n, total: items.length }) });
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (Buffer.byteLength(build(mid), 'utf8') <= capBytes) lo = mid;
        else hi = mid - 1;
      }
      const trimmed = build(lo);
      if (Buffer.byteLength(trimmed, 'utf8') <= capBytes) return { content: trimmed, originalBytes };
    }
  }
  return {
    content: JSON.stringify({ _truncated: note({}), preview: content.slice(0, Math.max(0, capBytes - 512)) }),
    originalBytes,
  };
}

async function fetchJson(url: string): Promise<unknown> {
  const res = await fetch(url);
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} from ${url}: ${text.slice(0, 300)}`);
  }
  return JSON.parse(text);
}

/**
 * Executes a tool call wrapped in a Sentry manual `gen_ai.execute_tool` span,
 * matching Sentry's documented Agent Tracing hierarchy and attributes.
 */
export async function executeAgentTool(params: {
  toolCallId: string;
  toolName: string;
  rawArgs: string;
  features: AgentFeatures;
  agentName: string;
  sandboxBaseUrl?: string;
}): Promise<{ content: string; record: ToolCallRecord }> {
  const baseUrl = params.sandboxBaseUrl || SANDBOX_BASE_URL;
  const startedAt = Date.now();
  const toolDefs = getToolDefinitions(params.features);
  const toolDef = toolDefs.find((d) => d.function.name === params.toolName);
  let parsedArgs: Record<string, unknown> = {};
  try {
    parsedArgs = params.rawArgs ? (JSON.parse(params.rawArgs) as Record<string, unknown>) : {};
  } catch {
    parsedArgs = { _raw: params.rawArgs };
  }

  return Sentry.startSpan(
    {
      op: 'gen_ai.execute_tool',
      name: `execute_tool ${params.toolName}`,
      attributes: {
        'gen_ai.operation.name': 'execute_tool',
        'gen_ai.agent.name': params.agentName,
        'gen_ai.pipeline.name': 'otel-root-cause-diagnosis',
        'gen_ai.tool.name': params.toolName,
        'gen_ai.tool.description': toolDef?.function.description ?? params.toolName,
        'gen_ai.tool.call.arguments': JSON.stringify(parsedArgs),
      },
    },
    async (span) => {
      try {
        if (!toolDef) {
          throw new Error(`Tool "${params.toolName}" is not available to ${params.agentName}`);
        }
        let result: unknown;
        switch (params.toolName) {
          case 'get_trace': {
            const traceId = String(parsedArgs.trace_id || '');
            result = await fetchJson(`${baseUrl}/api/traces/${encodeURIComponent(traceId)}`);
            break;
          }
          case 'get_trace_summary': {
            const traceId = String(parsedArgs.trace_id || '');
            const audit = params.features.asyncFanoutSummary
              ? `?asyncAudit=fanout${params.features.asyncConsumerLag ? ',lag' : ''}`
              : '';
            result = await fetchJson(`${baseUrl}/api/traces/${encodeURIComponent(traceId)}/summary${audit}`);
            if (!params.features.integrityAudit && result && typeof result === 'object') {
              delete (result as Record<string, unknown>).integrity;
            }
            break;
          }
          case 'inspect_trace_completeness': {
            const traceId = String(parsedArgs.trace_id || '');
            result = await fetchJson(`${baseUrl}/api/traces/${encodeURIComponent(traceId)}/completeness`);
            break;
          }
          case 'find_related_traces': {
            const qs = new URLSearchParams({
              attrKey: String(parsedArgs.attr_key || 'order.id'),
              attrValue: String(parsedArgs.attr_value || ''),
            });
            result = await fetchJson(`${baseUrl}/api/traces/search?${qs.toString()}`);
            break;
          }
          case 'get_span_detail': {
            const traceId = String(parsedArgs.trace_id || '');
            const spanId = String(parsedArgs.span_id || '');
            result = await fetchJson(
              `${baseUrl}/api/traces/${encodeURIComponent(traceId)}/spans/${encodeURIComponent(spanId)}`,
            );
            break;
          }
          case 'query_service_logs': {
            const qs = new URLSearchParams();
            if (parsedArgs.service) qs.set('service', String(parsedArgs.service));
            if (parsedArgs.trace_id) qs.set('traceId', String(parsedArgs.trace_id));
            if (params.features.correlationTools && parsedArgs.order_id) {
              qs.set('orderId', String(parsedArgs.order_id));
            }
            if (params.features.correlationTools && parsedArgs.level) {
              qs.set('level', String(parsedArgs.level));
            }
            result = await fetchJson(`${baseUrl}/api/logs?${qs.toString()}`);
            break;
          }
          default:
            throw new Error(`Unknown tool "${params.toolName}"`);
        }

        const capped = capToolResult(result, params.features.toolResultCapBytes);
        const content = capped.content;
        const resultBytes = Buffer.byteLength(content, 'utf8');
        span.setAttribute('tool.result_bytes', resultBytes);
        if (capped.originalBytes !== undefined) {
          span.setAttribute('tool.result_truncated', true);
          span.setAttribute('tool.result_original_bytes', capped.originalBytes);
        }
        const resultCount = countToolResult(content);
        if (resultCount !== undefined) {
          span.setAttribute('tool.result_count', resultCount);
          span.setAttribute('tool.result_empty', resultCount === 0);
        }
        span.setAttribute(
          'gen_ai.tool.call.result',
          resultBytes > MAX_SPAN_RESULT_BYTES
            ? `${content.slice(0, MAX_SPAN_RESULT_BYTES)}... [truncated, total=${resultBytes} bytes]`
            : content,
        );

        const durationMs = Date.now() - startedAt;
        return {
          content,
          record: {
            id: params.toolCallId,
            name: params.toolName,
            args: parsedArgs,
            resultPreview: content.length > 260 ? `${content.slice(0, 260)}…` : content,
            resultBytes,
            resultCount,
            durationMs,
            isError: false,
          },
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        span.setStatus({ code: 2, message: 'internal_error' });
        span.setAttribute('error.type', err instanceof Error ? err.constructor.name : 'Error');
        const errPayload = JSON.stringify({ error: message });
        const resultBytes = Buffer.byteLength(errPayload, 'utf8');
        span.setAttribute('gen_ai.tool.call.result', errPayload);
        span.setAttribute('tool.result_bytes', resultBytes);
        return {
          content: errPayload,
          record: {
            id: params.toolCallId,
            name: params.toolName,
            args: parsedArgs,
            resultPreview: errPayload,
            resultBytes,
            durationMs: Date.now() - startedAt,
            isError: true,
          },
        };
      }
    },
  );
}
