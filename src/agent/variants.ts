import type { AgentFeatures, AgentVariant } from '../shared/types.js';

const V2: AgentFeatures = {
  traceTool: 'summary',
  integrityAudit: true,
  correlationTools: true,
  protocolPrompt: true,
  turnCompaction: true,
  loopGuard: true,
  stepCapError: true,
  asyncFanoutSummary: false,
  asyncConsumerLag: false,
  asyncProtocolRules: false,
  toolResultCapBytes: 0,
};

const V3: AgentFeatures = {
  ...V2,
  asyncFanoutSummary: true,
  asyncConsumerLag: true,
  asyncProtocolRules: true,
  toolResultCapBytes: 64 * 1024,
};

export const VARIANT_FEATURES: Record<AgentVariant, AgentFeatures> = {
  v1: {
    traceTool: 'raw',
    integrityAudit: false,
    correlationTools: false,
    protocolPrompt: false,
    turnCompaction: false,
    loopGuard: false,
    stepCapError: false,
    asyncFanoutSummary: false,
    asyncConsumerLag: false,
    asyncProtocolRules: false,
    toolResultCapBytes: 0,
  },
  v2: V2,
  'v2-no-integrity': { ...V2, integrityAudit: false },
  'v2-no-correlation': { ...V2, correlationTools: false },
  'v2-no-protocol': { ...V2, protocolPrompt: false },
  'v2-no-compaction': { ...V2, turnCompaction: false },
  'v2-no-guard': { ...V2, loopGuard: false },
  v3: V3,
  'v3-no-lag': { ...V3, asyncConsumerLag: false },
  'v3-no-rules': { ...V3, asyncProtocolRules: false },
};

export const ALL_VARIANTS = Object.keys(VARIANT_FEATURES) as AgentVariant[];

/** The 7 variants of the published 357-run matrix. v3 came later and is not part of it. */
export const MATRIX_VARIANTS = ALL_VARIANTS.filter((v) => !v.startsWith('v3'));

export function isAgentVariant(value: string): value is AgentVariant {
  return Object.prototype.hasOwnProperty.call(VARIANT_FEATURES, value);
}

export function agentNameFor(variant: AgentVariant): string {
  return `TraceDetective-${variant}`;
}
