import * as Sentry from '@sentry/node';
import type OpenAI from 'openai';
import type { AgentMode, ToolCallRecord } from '../shared/types.js';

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
      description: 'Fetch a compact projected summary of an OpenTelemetry trace (strips noisy K8s/SDK metadata to save tokens).',
      parameters: {
        type: 'object',
        properties: {
          trace_id: { type: 'string', description: 'The OpenTelemetry trace ID to summarize.' },
        },
        required: ['trace_id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'inspect_trace_completeness',
      description: 'Run structural integrity checks on a trace: detects missing/dropped downstream spans, dangling parentSpanIds, unexplained time black holes, and broken async traceparent propagation.',
      parameters: {
        type: 'object',
        properties: {
          trace_id: { type: 'string', description: 'The OpenTelemetry trace ID to audit.' },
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
      description: 'Query microservice logs filtered by service, trace_id, order_id (correlates across missing/dropped spans!), or level.',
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

export function getToolDefinitions(mode: AgentMode): ToolDefinition[] {
  return mode === 'v1' ? V1_TOOL_DEFINITIONS : V2_TOOL_DEFINITIONS;
}

function getToolDescription(toolName: string, mode: AgentMode): string {
  const defs = getToolDefinitions(mode);
  const found = defs.find((d) => d.function.name === toolName);
  return found?.function.description ?? toolName;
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
  mode: AgentMode;
  agentName: string;
  sandboxBaseUrl?: string;
}): Promise<{ content: string; record: ToolCallRecord }> {
  const baseUrl = params.sandboxBaseUrl || SANDBOX_BASE_URL;
  const startedAt = Date.now();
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
        'gen_ai.tool.description': getToolDescription(params.toolName, params.mode),
        'gen_ai.tool.call.arguments': JSON.stringify(parsedArgs),
      },
    },
    async (span) => {
      try {
        let result: unknown;
        switch (params.toolName) {
          case 'get_trace': {
            const traceId = String(parsedArgs.trace_id || '');
            result = await fetchJson(`${baseUrl}/api/traces/${encodeURIComponent(traceId)}`);
            break;
          }
          case 'get_trace_summary': {
            const traceId = String(parsedArgs.trace_id || '');
            result = await fetchJson(`${baseUrl}/api/traces/${encodeURIComponent(traceId)}/summary`);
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
            if (params.mode === 'v2' && parsedArgs.order_id) {
              qs.set('orderId', String(parsedArgs.order_id));
            }
            if (params.mode === 'v2' && parsedArgs.level) {
              qs.set('level', String(parsedArgs.level));
            }
            result = await fetchJson(`${baseUrl}/api/logs?${qs.toString()}`);
            break;
          }
          default:
            throw new Error(`Unknown tool "${params.toolName}" for mode ${params.mode}`);
        }

        const content = JSON.stringify(result);
        const resultBytes = Buffer.byteLength(content, 'utf8');
        span.setAttribute('tool.result_bytes', resultBytes);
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
