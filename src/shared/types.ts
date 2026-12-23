export type AgentMode = 'v1' | 'v2';

/**
 * v1 and v2 are presets; the v2-no-* variants switch off exactly one v2 fix each
 * (leave-one-out ablation), so the contribution of every fix can be measured.
 */
export type AgentVariant =
  | 'v1'
  | 'v2'
  | 'v2-no-integrity'
  | 'v2-no-correlation'
  | 'v2-no-protocol'
  | 'v2-no-compaction'
  | 'v2-no-guard'
  /** post-matrix: v2 + async fan-out / consumer-lag audit + tool result cap (not part of the 357-run matrix) */
  | 'v3'
  /** v3 ablations: drop the lag field, or drop prompt rules 6-7 */
  | 'v3-no-lag'
  | 'v3-no-rules';

export interface AgentFeatures {
  /** raw: get_trace dumps raw OTLP JSON; summary: get_trace_summary + get_span_detail */
  traceTool: 'raw' | 'summary';
  /** keep the embedded integrity block in get_trace_summary output */
  integrityAudit: boolean;
  /** find_related_traces + order_id / level filters on query_service_logs */
  correlationTools: boolean;
  /** v2 branching protocol with early-stop rules (otherwise a generic prompt) */
  protocolPrompt: boolean;
  /** compact prior-turn tool output + [ACTIVE_TRACE_ID] anchor */
  turnCompaction: boolean;
  /** ToolLoopGuard: block duplicate calls, trip after 3 consecutive empty results */
  loopGuard: boolean;
  /** mark the invoke_agent span as error when the step cap is hit */
  stepCapError: boolean;
  /** v3: report linked async consumers as per-service counts instead of one entry per consumer span */
  asyncFanoutSummary: boolean;
  /** v3: add min/median/max lag between a publish span and the consumer spans linked to it */
  asyncConsumerLag: boolean;
  /** v3: add prompt rules 6-7 (how to read asyncConsumers; ignore evidence far from the trace in time) */
  asyncProtocolRules: boolean;
  /** v3: trim any tool result above this many bytes (0 = no cap) */
  toolResultCapBytes: number;
}

export type FailureClass =
  | 'missing-span'
  | 'broken-async'
  | 'multi-turn'
  | 'healthy'
  /** held-out: consumer runs in a separate trace reached through a span link */
  | 'async-linked'
  /** held-out: the gap is the parent's own un-instrumented work, not a dropped child */
  | 'local-work';

export type ScenarioSuite = 'core' | 'heldout';

export type SpanStatusCodeLabel = 'UNSET' | 'OK' | 'ERROR';

export type AttributeValue =
  | string
  | number
  | boolean
  | string[]
  | number[]
  | boolean[];

export interface SpanEvent {
  name: string;
  timestampMs: number;
  attributes: Record<string, AttributeValue>;
}

/**
 * Raw OTLP-style span stored in the in-memory sandbox TraceStore.
 * Intentionally carries realistic verbose k8s/host/process/sdk resource metadata
 * so v1 raw JSON dumping reproduces real production prompt bloat.
 */
export interface StoredSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: 'INTERNAL' | 'SERVER' | 'CLIENT' | 'PRODUCER' | 'CONSUMER';
  serviceName: string;
  startTimeMs: number;
  endTimeMs: number;
  durationMs: number;
  status: {
    code: SpanStatusCodeLabel;
    message?: string;
  };
  attributes: Record<string, AttributeValue>;
  resourceAttributes: Record<string, AttributeValue>;
  events: SpanEvent[];
  /** OTel span links (e.g. a messaging consumer linking back to its producer's creation context). */
  links?: SpanLinkRef[];
}

export interface SpanLinkRef {
  traceId: string;
  spanId: string;
}

export interface CompactSpan {
  spanId: string;
  parentSpanId?: string;
  service: string;
  name: string;
  kind: StoredSpan['kind'];
  startOffsetMs: number;
  durationMs: number;
  status: SpanStatusCodeLabel;
  errorMessage?: string;
  keyAttributes: Record<string, AttributeValue>;
  eventNames: string[];
}

export interface TraceIntegritySummary {
  isComplete: boolean;
  unexplainedGapMs: number;
  gapParentService?: string;
  /**
   * Business keys (order.id) of PRODUCER spans whose consumer could not be found:
   * no CONSUMER descendant in this trace and no span link anywhere pointing back.
   * Derived purely from span structure — no fault label is read.
   */
  brokenAsyncOrderIds: string[];
  /** Async boundaries whose consumer lives in another trace but is reachable through a span link. Always present for v1/v2. */
  linkedAsyncConsumers?: Array<{ destination: string; consumerTraceId: string; consumerService: string }>;
  /** v3 only (replaces linkedAsyncConsumers): one entry per async boundary, consumers grouped by service */
  asyncConsumers?: AsyncBoundaryConsumers[];
  warnings: string[];
}

export interface AsyncConsumerStats {
  service: string;
  /** consumer spans in other traces that carry a span link to this publish span */
  spanCount: number;
  /** ms from the publish span start to the linking consumer span start */
  lagMs?: { min: number; median: number; max: number };
  sampleTraceIds: string[];
}

export interface AsyncBoundaryConsumers {
  destination: string;
  producerService: string;
  producerSpanId: string;
  consumers: AsyncConsumerStats[];
}

export interface TraceSummary {
  traceId: string;
  rootService: string;
  rootSpanName: string;
  spanCount: number;
  totalDurationMs: number;
  errorCount: number;
  services: string[];
  businessKeys: Record<string, string>;
  integrity: TraceIntegritySummary;
  spans: CompactSpan[];
}

export interface UnexplainedGap {
  parentSpanId: string;
  parentService: string;
  parentSpanName: string;
  gapStartOffsetMs: number;
  gapEndOffsetMs: number;
  gapDurationMs: number;
  parentDurationMs: number;
  coveredByChildrenMs: number;
  expectedDownstreamHint?: string;
  reason: string;
}

export interface TraceCompletenessReport {
  traceId: string;
  isComplete: boolean;
  spanCount: number;
  danglingParentIds: Array<{ spanId: string; missingParentSpanId: string; service: string }>;
  orphanSpans: Array<{ spanId: string; service: string; name: string }>;
  unexplainedTimeGaps: UnexplainedGap[];
  suspectedDroppedDownstream: string[];
  asyncBoundaries: Array<{
    spanId: string;
    service: string;
    destination: string;
    orderId?: string;
    messageId?: string;
    /** in-trace: consumer is a descendant in this trace; linked: consumer in another trace via span link; unresolved: neither */
    consumerResolution: 'in-trace' | 'linked' | 'unresolved';
    linkedConsumers?: Array<{ traceId: string; spanId: string; service: string }>;
    /** only with aggregateAsync: linked consumers grouped by service (replaces linkedConsumers) */
    consumerStats?: AsyncConsumerStats[];
  }>;
  warnings: string[];
}

export interface ServiceLog {
  id: string;
  timestampMs: number;
  service: string;
  level: 'INFO' | 'WARN' | 'ERROR';
  message: string;
  traceId?: string;
  spanId?: string;
  orderId?: string;
  attributes?: Record<string, AttributeValue>;
}

export interface RelatedTraceMatch {
  traceId: string;
  rootService: string;
  rootSpanName: string;
  spanCount: number;
  totalDurationMs: number;
  errorCount: number;
  matchedKey: string;
  matchedValue: string;
  hasErrors: boolean;
  errorServices: string[];
  isAsyncOrphan: boolean;
}

export interface ScenarioMetadata {
  id: string;
  title: string;
  shortLabel: string;
  failureClass: FailureClass;
  /** core = the original 12; heldout = written after the agent + detector were frozen */
  suite?: ScenarioSuite;
  /**
   * true = the detector feature this scenario exercises was designed together with the
   * scenario (before the freeze commit), so it is NOT an independent held-out probe.
   */
  coDesignedWithDetector?: boolean;
  isShowcase: boolean;
  description: string;
  promptTemplate: string;
  followUpPrompts: string[];
}

export interface ScenarioGroundTruth {
  expectedService: string;
  expectedFailureClass: FailureClass;
  /** Acceptable substrings when checking if the agent identified the root cause service/reason */
  acceptedServices: string[];
  requiredKeywords: string[];
  /** Keywords that indicate the agent blamed the wrong innocent service */
  wrongBlameKeywords?: string[];
  /**
   * Strict service check: the parsed "Suspected root cause service" must equal one of
   * acceptedServices (no substring credit). Used by every held-out scenario.
   */
  strictService?: boolean;
  /** For multi-turn scenarios, turn-by-turn expected checks */
  turnChecks?: Array<{
    turnIndex: number;
    expectedService: string;
    acceptedServices: string[];
    requiredKeywords: string[];
    forbiddenKeywords?: string[];
  }>;
  summaryExplanation: string;
}

export interface ScenarioTriggerResult {
  scenario: ScenarioMetadata;
  traceId: string;
  secondaryTraceId?: string;
  orderId: string;
  prompt: string;
  followUpPrompts: string[];
  secondaryPrompt?: string;
  droppedSpanCount: number;
  asyncBroken: boolean;
}

export interface WaterfallPayload {
  primaryTrace: {
    traceId: string;
    spans: StoredSpan[];
    summary: TraceSummary;
    completeness: TraceCompletenessReport;
    rawBytes: number;
    summaryBytes: number;
  };
  relatedTraces: Array<{
    traceId: string;
    spans: StoredSpan[];
    summary: TraceSummary;
    isAsyncOrphan: boolean;
  }>;
  logs: ServiceLog[];
}

export interface ToolCallRecord {
  id: string;
  name: string;
  args: Record<string, unknown>;
  resultPreview: string;
  resultBytes: number;
  /** records returned (logs / related traces / spans); 0 = an empty 200 OK */
  resultCount?: number;
  durationMs: number;
  isError: boolean;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
}

export interface DiagnoseRequest {
  sessionId: string;
  mode: AgentMode;
  /** Optional ablation variant; defaults to `mode`. */
  variant?: AgentVariant;
  message: string;
  traceId?: string;
  orderId?: string;
  userId?: string;
  /** Optional hint for UI display (not leaked to the agent system prompt!) */
  turnLabel?: string;
}

export interface DiagnoseResponse {
  sessionId: string;
  mode: AgentMode;
  variant: AgentVariant;
  agentName: string;
  maxStepsExceeded: boolean;
  guardTripped: boolean;
  answer: string;
  suspectedService: string;
  confidence: 'high' | 'medium' | 'low' | 'unknown';
  toolCalls: ToolCallRecord[];
  usage: TokenUsage;
  durationMs: number;
  llmCalls: number;
  sentryTraceId?: string;
  activeTraceId?: string;
  turnNumber: number;
  promptBytesTotal: number;
}

export interface EvalTurnResult {
  turnIndex: number;
  prompt: string;
  response: DiagnoseResponse;
  passed: boolean;
  notes: string[];
}

export interface EvalCaseResult {
  scenarioId: string;
  title: string;
  failureClass: FailureClass;
  expectedService: string;
  groundTruthSummary: string;
  traceId: string;
  secondaryTraceId?: string;
  orderId: string;
  v1: {
    passed: boolean;
    accuracyScore: number;
    totalInputTokens: number;
    totalOutputTokens: number;
    totalTokens: number;
    totalCostUsd: number;
    totalDurationMs: number;
    totalToolCalls: number;
    totalToolPayloadBytes: number;
    turns: EvalTurnResult[];
  };
  v2: {
    passed: boolean;
    accuracyScore: number;
    totalInputTokens: number;
    totalOutputTokens: number;
    totalTokens: number;
    totalCostUsd: number;
    totalDurationMs: number;
    totalToolCalls: number;
    totalToolPayloadBytes: number;
    turns: EvalTurnResult[];
  };
}

export interface EvalReport {
  generatedAt: string;
  model: string;
  baseUrl: string;
  totalCases: number;
  summary: {
    v1: {
      passed: number;
      accuracyPct: number;
      avgInputTokens: number;
      avgOutputTokens: number;
      avgTotalTokens: number;
      totalCostUsd: number;
      avgDurationMs: number;
      p95DurationMs: number;
      avgToolPayloadBytes: number;
    };
    v2: {
      passed: number;
      accuracyPct: number;
      avgInputTokens: number;
      avgOutputTokens: number;
      avgTotalTokens: number;
      totalCostUsd: number;
      avgDurationMs: number;
      p95DurationMs: number;
      avgToolPayloadBytes: number;
    };
  };
  cases: EvalCaseResult[];
}
