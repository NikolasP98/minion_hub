export const BUILD_CHANNEL_COOKIE = 'minion-build-channel';
export const DEV_GATEWAY_COOKIE = 'minion-dev-gateway';

export const GATEWAY_TARGET_RELOAD = 'The gateway selection changed. Reload the page and retry.';

export class GatewayTargetChangedError extends Error {
  constructor() {
    super(GATEWAY_TARGET_RELOAD);
  }
}

export type GatewayTarget = { orgId?: string; gatewayId?: string };

export function matchesGatewayTarget(
  expected: { orgId?: unknown; gatewayId?: unknown },
  orgId: string,
  gatewayId: string | undefined,
): boolean {
  return !!gatewayId && expected.orgId === orgId && expected.gatewayId === gatewayId;
}

const documentTargets = new WeakMap<Document, Readonly<Required<GatewayTarget>>>();

/** Bind mutations to the first complete target of this browser document. */
export function displayedGatewayTarget(data: {
  activeOrgId?: string | null;
  hosts?: {
    activeChannel?: string;
    channels?: { channel: string; gatewayId?: string }[];
  };
}): Readonly<GatewayTarget> {
  if (typeof document === 'undefined') return {};
  const captured = documentTargets.get(document);
  if (captured) return captured;
  const orgId = data.activeOrgId;
  const gatewayId = data.hosts?.channels?.find(
    (endpoint) => endpoint.channel === data.hosts?.activeChannel,
  )?.gatewayId;
  if (!orgId || !gatewayId) return {};
  const target = Object.freeze({ orgId, gatewayId });
  documentTargets.set(document, target);
  return target;
}
