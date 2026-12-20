import * as Sentry from '@sentry/node';
import OpenAI from 'openai';
import type {
  AgentMode,
  DiagnoseRequest,
  DiagnoseResponse,
  ToolCallRecord,
} from '../shared/types.js';
import { executeAgentTool, getToolDefinitions } from './tools.js';

export const DEFAULT_MODEL = process.env.MODEL_NAME || 'qwen3-32b';
export const DEFAULT_BASE_URL =
  process.env.DASHSCOPE_BASE_URL || 'https://dashscope.aliyuncs.com/compatible-mode/v1';
const MAX_AGENT_STEPS = 8;

const V1_SYSTEM_PROMPT = `You are TraceDetective, an on-call microservice incident diagnosis assistant.
Use get_trace and query_service_logs to inspect the OpenTelemetry trace and identify the root cause service.
Provide a concise diagnosis naming the suspected root cause service, HTTP/error details, and your confidence.`;

const V2_SYSTEM_PROMPT = `You are TraceDetective v2, a disciplined SRE OpenTelemetry root-cause diagnosis agent.

Strict investigation protocol:
1. Always start by calling get_trace_summary AND inspect_trace_completeness on the ACTIVE trace_id for the current turn.
2. NEVER blame a parent/caller service if inspect_trace_completeness reports unexplainedTimeGaps or suspectedDroppedDownstream. Instead, immediately call query_service_logs with the business order_id and suspected downstream service name to uncover the dropped tail-sampled failure.
3. If the primary trace looks OK/green (zero errors) despite a reported failure — or if asyncBoundaries shows messaging.traceparent_propagated=false — immediately call find_related_traces with attr_key="order.id" and the order ID, then summarize the orphan trace and check its logs.
4. Call get_span_detail only when you need extra attributes for one specific span.
5. In multi-turn conversations, treat the ACTIVE trace_id stated in the current user turn as authoritative. Do NOT carry over root causes from a different earlier trace_id.
6. End your response with a clear summary containing:
   - Suspected root cause service (exact service name, or "none" / "client" if no backend outage)
   - Failure mechanism (missing span / broken traceparent / concrete error code / healthy)
   - Recommended fix.`;

type ChatMessage = OpenAI.Chat.Completions.ChatCompletionMessageParam;

interface SessionState {
  messages: ChatMessage[];
  activeTraceId?: string;
  turnCount: number;
}

const sessions = new Map<string, SessionState>();

function getSessionKey(sessionId: string, mode: AgentMode): string {
  return `${mode}:${sessionId}`;
}

export function resetSession(sessionId: string, mode?: AgentMode): void {
  if (mode) {
    sessions.delete(getSessionKey(sessionId, mode));
  } else {
    sessions.delete(getSessionKey(sessionId, 'v1'));
    sessions.delete(getSessionKey(sessionId, 'v2'));
  }
}

export function extractTraceId(text: string): string | undefined {
  const match = text.match(/\b[0-9a-f]{32}\b/i);
  return match?.[0]?.toLowerCase();
}

export function extractOrderId(text: string): string | undefined {
  const match = text.match(/\b(?:ord|ref|srch|inv|shp|whk)_[0-9]+_[0-9]+\b/i);
  return match?.[0];
}

/**
 * Rough token pricing helper for open-weight models on DashScope (USD per 1M tokens).
 * Values are approximate estimates for side-by-side comparison.
 */
export function estimateCostUsd(model: string, inputTokens: number, outputTokens: number): number {
  const lower = model.toLowerCase();
  let inRate = 0.28; // qwen3-32b approx USD / 1M input tokens
  let outRate = 1.1; // qwen3-32b approx USD / 1M output tokens
  if (lower.includes('235b')) {
    inRate = 0.56;
    outRate = 2.2;
  } else if (lower.includes('deepseek-v3') || lower.includes('deepseek-v4')) {
    inRate = 0.28;
    outRate = 0.85;
  } else if (lower.includes('flash') || lower.includes('7b') || lower.includes('8b')) {
    inRate = 0.08;
    outRate = 0.25;
  }
  return Number(((inputTokens * inRate + outputTokens * outRate) / 1_000_000).toFixed(6));
}

/**
 * Compacts tool outputs from previous turns in v2 so multi-turn Conversations
 * do not carry stale, bloated trace payloads across every subsequent LLM call.
 */
export function compactMessagesForNextTurn(messages: ChatMessage[], currentTurnStartIdx: number): ChatMessage[] {
  return messages.map((msg, idx) => {
    if (idx >= currentTurnStartIdx) return msg;
    if (msg.role === 'tool' && typeof msg.content === 'string' && msg.content.length > 240) {
      const origBytes = Buffer.byteLength(msg.content, 'utf8');
      let summary = '';
      try {
        const parsed = JSON.parse(msg.content) as Record<string, unknown>;
        if (typeof parsed.traceId === 'string') {
          summary = `traceId=${parsed.traceId}`;
          if (typeof parsed.spanCount === 'number') summary += `, spans=${parsed.spanCount}`;
          if (typeof parsed.isComplete === 'boolean') summary += `, isComplete=${parsed.isComplete}`;
          if (Array.isArray(parsed.suspectedDroppedDownstream) && parsed.suspectedDroppedDownstream.length > 0) {
            summary += `, dropped=${parsed.suspectedDroppedDownstream.join('|')}`;
          }
        } else if (Array.isArray(parsed.matches)) {
          summary = `relatedTraces=${parsed.matches.length}`;
        } else if (Array.isArray(parsed.logs)) {
          summary = `logs=${parsed.logs.length}`;
        }
      } catch {
        // fallback below
      }
      return {
        ...msg,
        content: `[compacted prior-turn tool output; original=${origBytes}B${summary ? `; ${summary}` : ''}]`,
      };
    }
    return msg;
  });
}

export function inferSuspectedService(answer: string): string {
  const lower = answer.toLowerCase();
  const knownServices = [
    'payment-service',
    'inventory-worker',
    'inventory-service',
    'fraud-service',
    'tax-service',
    'webhook-worker',
    'notification-worker',
    'refund-service',
    'search-service',
    'shipping-service',
    'order-service',
    'api-gateway',
  ];

  // 1. Explicit structured heading/label from v2 protocol (highest precision)
  const structuredPatterns = [
    /(?:^|\n)\s*#{1,4}\s*suspected root cause service[^\n]*\n+\s*(?:[-*]\s*)?\*{0,2}`?([a-z0-9-]+)/i,
    /suspected root cause service[:\s—–-]+(?:is\s+)?\*{0,2}`?([a-z0-9-]+)/i,
    /root cause(?:\s+service)?[:\s—–-]+(?:is\s+)?\*{0,2}`?([a-z0-9-]+)/i,
  ];
  for (const re of structuredPatterns) {
    const m = answer.match(re);
    const token = m?.[1]?.toLowerCase();
    if (!token) continue;
    if (knownServices.includes(token)) return token;
    if (token === 'none' || token === 'healthy') return 'none';
    if (token === 'client') return 'client';
  }

  // 2. Explicit blame/culprit phrasing referencing concrete services
  //    (checked BEFORE healthy/none keywords so disclaimers like "no outage" don't override a real service)
  for (const svc of knownServices) {
    const patterns = [
      new RegExp(`root cause[^.\\n]{0,50}${svc}`, 'i'),
      new RegExp(`suspected[^.\\n]{0,50}${svc}`, 'i'),
      new RegExp(`culprit[^.\\n]{0,50}${svc}`, 'i'),
      new RegExp(`caused by[^.\\n]{0,50}${svc}`, 'i'),
      new RegExp(`failure[^.\\n]{0,40}${svc}`, 'i'),
    ];
    if (patterns.some((p) => p.test(answer))) return svc;
  }

  // 3. Healthy / expected client error checks
  if (/(no backend outage|completely healthy|trace is healthy|no outage|recovered cleanly|no backend service failure)/.test(lower)) {
    return 'none';
  }
  if (/(client validation|client-side|client error|expired coupon|http 400)/.test(lower) && !lower.includes('payment-service')) {
    return 'client';
  }

  // 4. Fallback: first mentioned known service
  for (const svc of knownServices) {
    if (lower.includes(svc)) return svc;
  }
  return 'unknown';
}

function inferConfidence(answer: string): DiagnoseResponse['confidence'] {
  const lower = answer.toLowerCase();
  if (lower.includes('high confidence') || lower.includes('confidence: high') || lower.includes('confirmed')) return 'high';
  if (lower.includes('medium confidence') || lower.includes('confidence: medium') || lower.includes('likely')) return 'medium';
  if (lower.includes('low confidence') || lower.includes('uncertain')) return 'low';
  return 'medium';
}

function toSentryMessages(messages: ChatMessage[]): Array<{ role: string; parts: Array<Record<string, unknown>> }> {
  return messages.map((m) => {
    if (m.role === 'user') {
      return { role: 'user', parts: [{ type: 'text', content: String(m.content) }] };
    }
    if (m.role === 'assistant') {
      const parts: Array<Record<string, unknown>> = [];
      if (typeof m.content === 'string' && m.content) {
        parts.push({ type: 'text', content: m.content });
      }
      if ('tool_calls' in m && Array.isArray(m.tool_calls)) {
        for (const tc of m.tool_calls) {
          parts.push({
            type: 'tool_call',
            id: tc.id,
            name: tc.function.name,
            arguments: tc.function.arguments,
          });
        }
      }
      return { role: 'assistant', parts: parts.length ? parts : [{ type: 'text', content: '' }] };
    }
    if (m.role === 'tool') {
      return {
        role: 'tool',
        parts: [
          {
            type: 'tool_call_response',
            id: m.tool_call_id,
            content: typeof m.content === 'string' ? m.content.slice(0, 4000) : '',
          },
        ],
      };
    }
    return { role: m.role, parts: [{ type: 'text', content: String(m.content ?? '') }] };
  });
}

let cachedClient: OpenAI | null = null;
function getOpenAIClient(): OpenAI {
  const apiKey = process.env.DASHSCOPE_API_KEY?.trim();
  if (!apiKey) {
    throw new Error('DASHSCOPE_API_KEY is missing. Please fill .env (copy from .env.example) and restart.');
  }
  if (!cachedClient) {
    cachedClient = new OpenAI({
      apiKey,
      baseURL: process.env.DASHSCOPE_BASE_URL || DEFAULT_BASE_URL,
    });
  }
  return cachedClient;
}

export async function runDiagnosis(
  req: DiagnoseRequest,
  options?: { sandboxBaseUrl?: string; model?: string; enableThinking?: boolean },
): Promise<DiagnoseResponse> {
  const mode = req.mode;
  const agentName = mode === 'v1' ? 'TraceDetective-v1' : 'TraceDetective-v2';
  const systemPrompt = mode === 'v1' ? V1_SYSTEM_PROMPT : V2_SYSTEM_PROMPT;
  const toolDefs = getToolDefinitions(mode);
  const model = options?.model || process.env.MODEL_NAME || DEFAULT_MODEL;
  const enableThinking = options?.enableThinking ?? process.env.ENABLE_THINKING === 'true';
  const userId = req.userId || 'sre-demo-user';

  const key = getSessionKey(req.sessionId, mode);
  let state = sessions.get(key);
  if (!state) {
    state = { messages: [], turnCount: 0 };
    sessions.set(key, state);
  }

  // Compact prior-turn tool results in v2 before appending the new turn
  const turnStartIdx = state.messages.length;
  if (mode === 'v2' && state.messages.length > 0) {
    state.messages = compactMessagesForNextTurn(state.messages, turnStartIdx);
  }

  const detectedTraceId = req.traceId || extractTraceId(req.message);
  const detectedOrderId = req.orderId || extractOrderId(req.message);
  if (detectedTraceId) {
    state.activeTraceId = detectedTraceId;
  }

  const userTurnContent =
    mode === 'v2' && state.activeTraceId
      ? `[ACTIVE_TRACE_ID=${state.activeTraceId}${detectedOrderId ? ` | ORDER_ID=${detectedOrderId}` : ''}]\n${req.message}`
      : req.message;

  state.messages.push({ role: 'user', content: userTurnContent });
  state.turnCount += 1;
  const turnNumber = state.turnCount;

  const client = getOpenAIClient();
  const startedAt = Date.now();
  const toolCalls: ToolCallRecord[] = [];
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCachedInputTokens = 0;
  let llmCalls = 0;
  let promptBytesTotal = 0;
  let finalAnswer = '';

  return Sentry.withIsolationScope(async () => {
    Sentry.setConversationId(req.sessionId);
    Sentry.setUser({ id: userId, username: userId });

    return Sentry.startSpan(
      {
        op: 'gen_ai.invoke_agent',
        name: `invoke_agent ${agentName}`,
        attributes: {
          'gen_ai.operation.name': 'invoke_agent',
          'gen_ai.agent.name': agentName,
          'gen_ai.pipeline.name': 'otel-root-cause-diagnosis',
          'gen_ai.request.model': model,
          'gen_ai.system_instructions': systemPrompt,
          'gen_ai.tool.definitions': JSON.stringify(
            toolDefs.map((d) => ({ name: d.function.name, description: d.function.description })),
          ),
          'gen_ai.input.messages': JSON.stringify(toSentryMessages(state.messages.slice(-1))),
          'trace_detective.mode': mode,
          'trace_detective.turn': turnNumber,
          ...(state.activeTraceId ? { 'trace_detective.target_trace_id': state.activeTraceId } : {}),
        },
      },
      async (agentSpan) => {
        const sentryTraceId = agentSpan.spanContext().traceId;

        for (let step = 0; step < MAX_AGENT_STEPS; step++) {
          const requestMessages: ChatMessage[] = [
            { role: 'system', content: systemPrompt },
            ...state.messages,
          ];
          promptBytesTotal += Buffer.byteLength(JSON.stringify(requestMessages), 'utf8');

          // Finish model call completely BEFORE running tools so gen_ai.chat and gen_ai.execute_tool are siblings
          const reqBody = {
            model,
            messages: requestMessages,
            tools: toolDefs,
            tool_choice: 'auto' as const,
            temperature: 0.1,
            ...(enableThinking ? {} : ({ enable_thinking: false } as Record<string, unknown>)),
          };

          const completion = await client.chat.completions.create(
            reqBody as OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming,
          );
          llmCalls += 1;

          totalInputTokens += completion.usage?.prompt_tokens ?? 0;
          totalOutputTokens += completion.usage?.completion_tokens ?? 0;
          totalCachedInputTokens +=
            (completion.usage as { prompt_tokens_details?: { cached_tokens?: number } } | undefined)
              ?.prompt_tokens_details?.cached_tokens ?? 0;

          const choice = completion.choices[0]?.message;
          if (!choice) {
            finalAnswer = 'Model returned an empty response.';
            break;
          }

          state.messages.push({
            role: 'assistant',
            content: choice.content ?? '',
            ...(choice.tool_calls?.length ? { tool_calls: choice.tool_calls } : {}),
          });

          if (!choice.tool_calls || choice.tool_calls.length === 0) {
            finalAnswer = choice.content ?? '';
            break;
          }

          // Execute requested tool calls sequentially as clean sibling gen_ai.execute_tool spans
          for (const tc of choice.tool_calls) {
            const { content, record } = await executeAgentTool({
              toolCallId: tc.id,
              toolName: tc.function.name,
              rawArgs: tc.function.arguments,
              mode,
              agentName,
              sandboxBaseUrl: options?.sandboxBaseUrl,
            });
            toolCalls.push(record);
            state.messages.push({
              role: 'tool',
              tool_call_id: tc.id,
              content,
            });
          }
        }

        let maxStepsExceeded = false;
        if (!finalAnswer) {
          maxStepsExceeded = true;
          finalAnswer = 'Reached maximum reasoning steps without a final conclusion.';
          // Surface silent step-ceiling exits as real errors in Sentry dashboards & alerts
          if (mode === 'v2') {
            agentSpan.setStatus({ code: 2, message: 'max_steps_exceeded' });
            agentSpan.setAttribute('error.type', 'MaxStepsExceededError');
          }
        }

        const totalTokens = totalInputTokens + totalOutputTokens;
        agentSpan.setAttributes({
          'gen_ai.output.messages': JSON.stringify([
            { role: 'assistant', parts: [{ type: 'text', content: finalAnswer }] },
          ]),
          'gen_ai.usage.input_tokens': totalInputTokens,
          'gen_ai.usage.output_tokens': totalOutputTokens,
          'gen_ai.usage.total_tokens': totalTokens,
          ...(totalCachedInputTokens > 0
            ? { 'gen_ai.usage.cache_read.input_tokens': totalCachedInputTokens }
            : {}),
          'trace_detective.tool_call_count': toolCalls.length,
          'trace_detective.llm_calls': llmCalls,
          'trace_detective.prompt_bytes_total': promptBytesTotal,
          ...(maxStepsExceeded ? { 'trace_detective.max_steps_exceeded': true } : {}),
        });

        const durationMs = Date.now() - startedAt;
        return {
          sessionId: req.sessionId,
          mode,
          agentName,
          answer: finalAnswer,
          suspectedService: inferSuspectedService(finalAnswer),
          confidence: inferConfidence(finalAnswer),
          toolCalls,
          usage: {
            inputTokens: totalInputTokens,
            outputTokens: totalOutputTokens,
            totalTokens,
            estimatedCostUsd: estimateCostUsd(model, totalInputTokens, totalOutputTokens),
          },
          durationMs,
          llmCalls,
          sentryTraceId,
          activeTraceId: state.activeTraceId,
          turnNumber,
          promptBytesTotal,
        };
      },
    );
  });
}
