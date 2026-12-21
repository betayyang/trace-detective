import type { AgentFeatures, AgentVariant } from '../shared/types.js';

const V2: AgentFeatures = {
  traceTool: 'summary',
  integrityAudit: true,
  correlationTools: true,
  protocolPrompt: true,
  turnCompaction: true,
  loopGuard: true,
  stepCapError: true,
  dynamicGuardHint: false,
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
    dynamicGuardHint: false,
  },
  v2: V2,
  'v2-no-integrity': { ...V2, integrityAudit: false },
  'v2-no-correlation': { ...V2, correlationTools: false },
  'v2-no-protocol': { ...V2, protocolPrompt: false },
  'v2-no-compaction': { ...V2, turnCompaction: false },
  'v2-no-guard': { ...V2, loopGuard: false },
  'v2-dynamic-hint': { ...V2, dynamicGuardHint: true },
};

export const ALL_VARIANTS = Object.keys(VARIANT_FEATURES) as AgentVariant[];

export function isAgentVariant(value: string): value is AgentVariant {
  return Object.prototype.hasOwnProperty.call(VARIANT_FEATURES, value);
}

export function agentNameFor(variant: AgentVariant): string {
  return `TraceDetective-${variant}`;
}
