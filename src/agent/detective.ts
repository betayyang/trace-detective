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

/** Ablation (v2-no-protocol): same v2 tools and output format, without the branching / early-stop protocol. */
const GENERIC_SUMMARY_TOOLS_PROMPT = `You are TraceDetective, an on-call microservice incident diagnosis assistant.
Use the available tools to inspect the OpenTelemetry trace and identify the root cause service.

End concisely with:
- Suspected root cause service: <exact service name, or "none" / "client">
- Failure mechanism: <concise error code / dropped span / broken traceparent / healthy>
- Recommended fix: <1–2 actionable lines>`;

const IGNORED_CORRELATION_KEYS = new Set(['service.instance.id', 'thread.id']);

export class ToolLoopGuard {
  private readonly seenSignatures = new Set<string>();
  private readonly seenTraceIds = new Set<string>();
  private readonly observedKeys = new Map<string, { key: string; value: string }>();
  private readonly exhaustedKeys = new Set<string>();
  private emptyStreak = 0;
  public tripped = false;

  constructor(private readonly options: { dynamicHint?: boolean } = {}) {}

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
      if (this.options.dynamicHint) {
        if (toolName === 'find_related_traces') {
          const parsedArgs = this.parseArgs(rawArgs);
          const attrKey = typeof parsedArgs.attr_key === 'string' && parsedArgs.attr_key ? parsedArgs.attr_key : 'order.id';
          const attrValue = typeof parsedArgs.attr_value === 'string' ? parsedArgs.attr_value : '';
          const candidate = attrValue ? `${attrKey}=${attrValue}` : '';
          if (candidate && this.observedKeys.has(candidate) && !this.exhaustedKeys.has(candidate)) {
            this.seenSignatures.add(normalized);
            return { blocked: false };
          }
        }
        const untried = Array.from(this.observedKeys.entries())
          .filter(([id]) => !this.exhaustedKeys.has(id))
          .map(([, entry]) => entry);
        this.tripped = true;
        if (untried.length > 0) {
          return {
            blocked: true,
            reason: `Circuit breaker tripped after ${this.emptyStreak} consecutive empty tool results. Stop repeating empty queries. Untried correlation keys on this trace: ${untried.map((k) => `${k.key}=${k.value}`).join(', ')}. Try find_related_traces with one of these untried keys, or synthesize your final answer from existing evidence.`,
          };
        }
        return {
          blocked: true,
          reason: `Circuit breaker tripped after ${this.emptyStreak} consecutive empty tool results. No untried correlation keys remain on this trace — stop calling tools and synthesize your final answer from existing evidence.`,
        };
      }
      this.tripped = true;
      return {
        blocked: true,
        reason: `Circuit breaker tripped after ${this.emptyStreak} consecutive empty tool results. Stop guessing and report what evidence is missing or use correlation by order.id.`,
      };
    }
    this.seenSignatures.add(normalized);
    return { blocked: false };
  }

  recordResult(content: string, toolName?: string, rawArgs?: string): void {
    if (!this.options.dynamicHint) {
      if (countToolResult(content) === 0) {
        this.emptyStreak += 1;
        return;
      }
      this.emptyStreak = 0;
      return;
    }

    const parsed = this.parseJson(content);
    this.observeTraceMetadata(parsed);

    if (toolName === 'find_related_traces') {
      const args = this.parseArgs(rawArgs ?? '');
      const attrKey = typeof args.attr_key === 'string' && args.attr_key ? args.attr_key : 'order.id';
      const attrValue = typeof args.attr_value === 'string' ? args.attr_value : '';
      if (attrValue) this.exhaustedKeys.add(`${attrKey}=${attrValue}`);

      const matches =
        parsed && !Array.isArray(parsed) && Array.isArray(parsed.matches)
          ? (parsed.matches as Array<Record<string, unknown>>)
          : [];
      let foundNewTrace = false;
      for (const m of matches) {
        if (typeof m?.traceId === 'string' && m.traceId) {
          if (!this.seenTraceIds.has(m.traceId)) {
            foundNewTrace = true;
          }
          this.seenTraceIds.add(m.traceId);
        }
      }
      if (foundNewTrace) {
        this.emptyStreak = 0;
      } else {
        this.emptyStreak += 1;
      }
      return;
    }

    if (toolName === 'query_service_logs') {
      if (countToolResult(content) === 0) {
        const args = this.parseArgs(rawArgs ?? '');
        if (typeof args.order_id === 'string' && args.order_id) {
          this.exhaustedKeys.add(`order.id=${args.order_id}`);
        }
        this.emptyStreak += 1;
        return;
      }
      this.emptyStreak = 0;
      return;
    }

    if (countToolResult(content) === 0) {
      this.emptyStreak += 1;
      return;
    }
    this.emptyStreak = 0;
  }

  private observeTraceMetadata(parsed: Record<string, unknown> | unknown[] | null): void {
    if (!parsed) return;
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (item && typeof item === 'object') {
          this.observeSpanObject(item as Record<string, unknown>);
        }
      }
      return;
    }
    if (typeof parsed.traceId === 'string' && parsed.traceId) {
      this.seenTraceIds.add(parsed.traceId);
    }
    this.collectIdAttributes(parsed.businessKeys);
    this.collectIdAttributes(parsed.attributes);
    if (Array.isArray(parsed.spans)) {
      for (const span of parsed.spans) {
        if (span && typeof span === 'object') {
          this.observeSpanObject(span as Record<string, unknown>);
        }
      }
    }
  }

  private observeSpanObject(span: Record<string, unknown>): void {
    if (typeof span.traceId === 'string' && span.traceId) {
      this.seenTraceIds.add(span.traceId);
    }
    this.collectIdAttributes(span.keyAttributes);
    this.collectIdAttributes(span.attributes);
  }

  private collectIdAttributes(bag: unknown): void {
    if (!bag || typeof bag !== 'object' || Array.isArray(bag)) return;
    for (const [k, v] of Object.entries(bag as Record<string, unknown>)) {
      if (
        k.endsWith('.id') &&
        !IGNORED_CORRELATION_KEYS.has(k) &&
        typeof v === 'string' &&
        v.trim().length > 0
      ) {
        const entryId = `${k}=${v}`;
        if (!this.observedKeys.has(entryId)) {
          this.observedKeys.set(entryId, { key: k, value: v });
        }
      }
    }
  }

  private parseJson(raw: string): Record<string, unknown> | unknown[] | null {
    try {
      const val: unknown = JSON.parse(raw);
      if (val && typeof val === 'object') return val as Record<string, unknown> | unknown[];
      return null;
    } catch {
      return null;
    }
  }

  private parseArgs(rawArgs: string): Record<string, unknown> {
    try {
      const val: unknown = rawArgs ? JSON.parse(rawArgs) : {};
      return val && typeof val === 'object' && !Array.isArray(val) ? (val as Record<string, unknown>) : {};
    } catch {
      return {};
    }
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
        ? V2_SYSTEM_PROMPT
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
        const loopGuard = features.loopGuard
          ? new ToolLoopGuard({ dynamicHint: features.dynamicGuardHint })
          : null;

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
            loopGuard?.recordResult(content, tc.function.name, tc.function.arguments);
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
