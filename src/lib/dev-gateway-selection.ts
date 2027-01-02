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

type GatewayLayoutData = {
  activeOrgId?: string | null;
  hosts?: {
    activeChannel?: string;
    singleGateway?: boolean;
    channels?: { channel: string; gatewayId?: string }[];
  };
};

/** Bind mutations to the first complete target of this browser document. */
export function displayedGatewayTarget(data: GatewayLayoutData): Readonly<GatewayTarget> {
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

/** Only act on instance data from the destination captured by this document. */
export function gatewayTargetForDisplay(
  data: GatewayLayoutData,
  displayed: { orgId?: string | null; gatewayId?: string | null },
): Readonly<GatewayTarget> | null {
  const target = displayedGatewayTarget(data);
  if (!target.orgId || !target.gatewayId) return null;
  if (displayed.orgId && displayed.gatewayId) {
    return matchesGatewayTarget(displayed, target.orgId, target.gatewayId) ? target : null;
  }
  // Old display payloads need the same single-gateway destination as before.
  if (
    data.hosts?.singleGateway &&
    data.activeOrgId === target.orgId &&
    (!displayed.orgId || displayed.orgId === target.orgId) &&
    (!displayed.gatewayId || displayed.gatewayId === target.gatewayId)
  ) {
    return target;
  }
  return null;
}
