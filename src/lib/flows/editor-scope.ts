import type { WorkingFlow } from './flow-ops';

export type FlowProposal = { flow: WorkingFlow; baseUpdatedAt: number };

export const FLOW_ACTOR_HEADER = 'x-hub-flow-actor';
export const FLOW_ORG_HEADER = 'x-hub-flow-org';
export const FLOW_VERSION_CONFLICT = 'flow_version_conflict';

export function flowVersion(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}
