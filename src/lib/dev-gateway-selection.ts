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

export function displayedGatewayTarget(data: {
  activeOrgId?: string | null;
  hosts?: {
    activeChannel?: string;
    channels?: { channel: string; gatewayId?: string }[];
  };
}): GatewayTarget {
  const gatewayId = data.hosts?.channels?.find(
    (endpoint) => endpoint.channel === data.hosts?.activeChannel,
  )?.gatewayId;
  return { orgId: data.activeOrgId ?? undefined, gatewayId };
}
