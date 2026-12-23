import * as Sentry from '@sentry/node';
import OpenAI from 'openai';
import type {
  AgentVariant,
  DiagnoseRequest,
  DiagnoseResponse,
  ToolCallRecord,
} from '../shared/types.js';
import { countToolResult, executeAgentTool, getToolDefinitions } from './tools.js';
import { ALL_VARIANTS, VARIANT_FEATURES, agentNameFor } from './variants.js';

export const DEFAULT_MODEL = process.env.MODEL_NAME || 'qwen3-32b';
export const DEFAULT_BASE_URL =
  process.env.DASHSCOPE_BASE_URL || 'https://dashscope.aliyuncs.com/compatible-mode/v1';
const MAX_AGENT_STEPS = 8;

const V1_SYSTEM_PROMPT = `You are TraceDetective, an on-call microservice incident diagnosis assistant.
Use get_trace and query_service_logs to inspect the OpenTelemetry trace and identify the root cause service.
Provide a concise diagnosis naming the suspected root cause service, HTTP/error details, and your confidence.`;

const V2_SYSTEM_PROMPT = `You are TraceDetective v2, a fast, disciplined SRE OpenTelemetry root-cause agent.

Protocol (strictly follow early-stop rules to minimize latency and tokens):
1. Call get_trace_summary(ACTIVE_TRACE_ID) FIRST. It already includes a built-in integrity audit: integrity.isComplete, integrity.unexplainedGapMs, integrity.gapParentService, integrity.brokenAsyncOrderIds, and integrity.warnings.
2. EARLY-STOP: If integrity.isComplete === true AND the summary already reveals the root cause (or healthy / client-400 / clean fallback status), STOP calling tools immediately and write your final diagnosis. Do NOT call query_service_logs, find_related_traces, or get_span_detail unnecessarily.
3. If integrity.unexplainedGapMs > 0 (dropped downstream span), NEVER blame integrity.gapParentService. Call query_service_logs(order_id=<businessKeys["order.id"]>, level="ERROR") ONCE to reveal the dropped downstream culprit, then immediately answer.
4. If integrity.brokenAsyncOrderIds is non-empty, call find_related_traces("order.id", order_id) and query_service_logs(order_id=order_id, level="ERROR") in parallel (only call get_trace_summary on the orphan trace if needed), then immediately answer.
5. In multi-turn sessions, [ACTIVE_TRACE_ID=...] in the current turn is authoritative — never carry over prior-turn root causes.

End concisely with:
- Suspected root cause service: <exact service name, or "none" / "client">
- Failure mechanism: <concise error code / dropped span / broken traceparent / healthy>
- Recommended fix: <1–2 actionable lines>`;

/** v3: the v2 protocol plus two rules for the aggregated async audit. v2's prompt itself is unchanged. */
const V3_SYSTEM_PROMPT = V2_SYSTEM_PROMPT.replace('TraceDetective v2', 'TraceDetective v3').replace(
  '\n\nEnd concisely with:',
  `
6. integrity.asyncConsumers lists, for every async boundary, each consumer service with spanCount (consumer spans in other traces that link to that one publish span) and lagMs (min/median/max ms from the publish to those consumer spans). A linked consumer is NOT proof that it was healthy. Compare the consumers of the same boundary: one whose lag is far above its siblings (seconds or minutes against milliseconds) was stalled or delayed and is the suspect; confirm with query_service_logs(service=<that consumer>, level="WARN") or level="ERROR". A spanCount far above its usual handful means many messages were published under one context (a queue flood) or redelivered.
7. Only use evidence close in time to the active trace. Ignore errors logged long before the trace started (for example startup errors).

End concisely with:`,
);

/** Ablation (v2-no-protocol): same v2 tools and output format, without the branching / early-stop protocol. */
const GENERIC_SUMMARY_TOOLS_PROMPT = `You are TraceDetective, an on-call microservice incident diagnosis assistant.
Use the available tools to inspect the OpenTelemetry trace and identify the root cause service.

End concisely with:
- Suspected root cause service: <exact service name, or "none" / "client">
- Failure mechanism: <concise error code / dropped span / broken traceparent / healthy>
- Recommended fix: <1–2 actionable lines>`;

export class ToolLoopGuard {
  private readonly seenSignatures = new Set<string>();
  private emptyStreak = 0;
  public tripped = false;

  checkBeforeCall(toolName: string, rawArgs: string): { blocked: boolean; reason?: string } {
    const normalized = this.signature(toolName, rawArgs);
    if (this.seenSignatures.has(normalized)) {
      this.tripped = true;
      return {
        blocked: true,
        reason: `Duplicate tool call blocked (${toolName}). Stop repeating the same query and switch strategy or synthesize your final answer from existing evidence.`,
      };
    }
    if (this.emptyStreak >= 3) {
      this.tripped = true;
      return {
        blocked: true,
        reason: `Circuit breaker tripped after ${this.emptyStreak} consecutive empty tool results. Stop guessing and report what evidence is missing or use correlation by order.id.`,
      };
    }
    this.seenSignatures.add(normalized);
    return { blocked: false };
  }

  recordResult(content: string): void {
    if (countToolResult(content) === 0) {
      this.emptyStreak += 1;
      return;
    }
    this.emptyStreak = 0;
  }

  private signature(toolName: string, rawArgs: string): string {
    try {
      const obj = rawArgs ? (JSON.parse(rawArgs) as Record<string, unknown>) : {};
      const sorted = Object.keys(obj)
        .sort()
        .reduce<Record<string, unknown>>((acc, k) => {
          acc[k] = obj[k];
          return acc;
        }, {});
      return `${toolName}:${JSON.stringify(sorted)}`;
    } catch {
      return `${toolName}:${rawArgs}`;
    }
  }
}

type ChatMessage = OpenAI.Chat.Completions.ChatCompletionMessageParam;

interface SessionState {
  messages: ChatMessage[];
  activeTraceId?: string;
  turnCount: number;
}

const sessions = new Map<string, SessionState>();

function getSessionKey(sessionId: string, variant: AgentVariant): string {
  return `${variant}:${sessionId}`;
}

export function resetSession(sessionId: string, variant?: AgentVariant): void {
  for (const v of variant ? [variant] : ALL_VARIANTS) {
    sessions.delete(getSessionKey(sessionId, v));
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
  // Models often bold or code-format the label ("**Suspected root cause service:** none"):
  // strip inline markdown emphasis / code marks before matching.
  const text = answer.replace(/\*\*|__|`/g, '');
  const lower = text.toLowerCase();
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
    // held-out scenario services (answer parsing only)
    'catalog-service',
    'recommendation-service',
    'ledger-worker',
    'refund-worker',
  ];

  // 1. Explicit structured heading/label from v2 protocol (highest precision)
  const structuredPatterns = [
    /(?:^|\n)\s*#{1,4}\s*suspected root cause service[^\n]*\n+\s*(?:[-*]\s*)?\*{0,2}`?([a-z0-9-]+)/i,
    /suspected root cause service[:\s—–-]+(?:is\s+)?\*{0,2}`?([a-z0-9-]+)/i,
    /root cause(?:\s+service)?[:\s—–-]+(?:is\s+)?\*{0,2}`?([a-z0-9-]+)/i,
  ];
  for (const re of structuredPatterns) {
    const m = text.match(re);
    const token = m?.[1]?.toLowerCase();
    if (!token) continue;
    if (knownServices.includes(token)) return token;
    // Any service-shaped name in the structured answer line (not only the 12 core services)
    if (/^[a-z0-9]+(?:-[a-z0-9]+)*-(?:service|worker|gateway|api)$/.test(token)) return token;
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
    if (patterns.some((p) => p.test(text))) return svc;
  }

  // 3. Healthy / expected client error checks
  if (/(no backend outage|completely healthy|trace is healthy|no outage|recovered cleanly|no backend service failure|no backend failure|nothing failed|no service failed|did not fail|no failure (?:occurred|found|detected))/.test(lower)) {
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
  const variant: AgentVariant = req.variant ?? mode;
  const features = VARIANT_FEATURES[variant];
  const agentName = agentNameFor(variant);
  const systemPrompt =
    features.traceTool === 'raw'
      ? V1_SYSTEM_PROMPT
      : features.protocolPrompt
        ? features.asyncFanoutSummary
          ? V3_SYSTEM_PROMPT
          : V2_SYSTEM_PROMPT
        : GENERIC_SUMMARY_TOOLS_PROMPT;
  const toolDefs = getToolDefinitions(features);
  const model = options?.model || process.env.MODEL_NAME || DEFAULT_MODEL;
  const enableThinking = options?.enableThinking ?? process.env.ENABLE_THINKING === 'true';
  const userId = req.userId || 'sre-demo-user';

  const key = getSessionKey(req.sessionId, variant);
  let state = sessions.get(key);
  if (!state) {
    state = { messages: [], turnCount: 0 };
    sessions.set(key, state);
  }

  // Compact prior-turn tool results before appending the new turn
  const turnStartIdx = state.messages.length;
  if (features.turnCompaction && state.messages.length > 0) {
    state.messages = compactMessagesForNextTurn(state.messages, turnStartIdx);
  }

  const detectedTraceId = req.traceId || extractTraceId(req.message);
  const detectedOrderId = req.orderId || extractOrderId(req.message);
  if (detectedTraceId) {
    state.activeTraceId = detectedTraceId;
  }

  const userTurnContent =
    features.turnCompaction && state.activeTraceId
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
          'trace_detective.variant': variant,
          'trace_detective.turn': turnNumber,
          ...(state.activeTraceId ? { 'trace_detective.target_trace_id': state.activeTraceId } : {}),
        },
      },
      async (agentSpan) => {
        const sentryTraceId = agentSpan.spanContext().traceId;
        const loopGuard = features.loopGuard ? new ToolLoopGuard() : null;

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
            if (loopGuard) {
              const guard = loopGuard.checkBeforeCall(tc.function.name, tc.function.arguments);
              if (guard.blocked) {
                const blockedPayload = JSON.stringify({
                  guardrail: 'empty_tool_loop_tripped',
                  message: guard.reason,
                });
                agentSpan.setAttribute('guardrail.empty_tool_loop_tripped', true);
                toolCalls.push({
                  id: tc.id,
                  name: tc.function.name,
                  args: { _blocked: true },
                  resultPreview: blockedPayload,
                  resultBytes: Buffer.byteLength(blockedPayload, 'utf8'),
                  durationMs: 0,
                  isError: true,
                });
                state.messages.push({
                  role: 'tool',
                  tool_call_id: tc.id,
                  content: blockedPayload,
                });
                continue;
              }
            }
            const { content, record } = await executeAgentTool({
              toolCallId: tc.id,
              toolName: tc.function.name,
              rawArgs: tc.function.arguments,
              features,
              agentName,
              sandboxBaseUrl: options?.sandboxBaseUrl,
            });
            loopGuard?.recordResult(content);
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
          if (features.stepCapError) {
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
          variant,
          agentName,
          maxStepsExceeded,
          guardTripped: loopGuard?.tripped ?? false,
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
