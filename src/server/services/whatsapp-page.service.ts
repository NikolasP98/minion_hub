import { findOrgGatewayRpc, type OrgGatewayRpc } from '$lib/server/gateway-rpc';
import { rejectSimulatedDelegation } from '$server/auth/effective-authority';
import { currentBuildChannel } from '$server/gateway-channel';
import type { CoreCtx } from '$server/auth/core-ctx';
import type { GatewayChannel } from './gateway.pg.service';
import { resolveChannelEndpoint } from './gateway-lease.service';
import { isPluginDisabledForOrg } from './plugin-org.service';

export interface WhatsAppPageGateway {
  /** The resolved gateway; the page binds each send intent to it (item 118 review). */
  id: string;
  channel: GatewayChannel;
  label: string;
}

export type WhatsAppPageTarget =
  | { status: 'no_gateway'; gateway: null }
  | { status: 'plugin_disabled'; gateway: WhatsAppPageGateway }
  | { status: 'ok'; gateway: WhatsAppPageGateway; rpc: OrgGatewayRpc };

/**
 * Spec 168 FR-01/FR-02: the gateway the WhatsApp page reads and sends through is the one
 * resolved for (organisation, build channel); the plugin switch is read for that gateway.
 */
export async function resolveWhatsAppPageTarget(
  ctx: Pick<CoreCtx, 'db' | 'tenantId'>,
): Promise<WhatsAppPageTarget> {
  const channel = currentBuildChannel();
  const rpc = await findOrgGatewayRpc(ctx.tenantId, channel);
  if (!rpc) return { status: 'no_gateway', gateway: null };
  const gateway = {
    id: rpc.gatewayId,
    channel,
    label: channel === 'dev' ? 'Dev gateway' : 'Production gateway',
  };
  if (await isPluginDisabledForOrg(ctx, rpc.gatewayId, 'whatsapp'))
    return { status: 'plugin_disabled', gateway };
  return { status: 'ok', gateway, rpc };
}

/**
 * The Home dock's link authority (item 118 review): true only when the build channel's
 * gateway resolves for the organisation and its persisted WhatsApp switch is on.
 */
export async function whatsAppPageActive(ctx: Pick<CoreCtx, 'db' | 'tenantId'>): Promise<boolean> {
  rejectSimulatedDelegation();
  const gateway = await resolveChannelEndpoint(ctx.tenantId, currentBuildChannel());
  return !!gateway && !(await isPluginDisabledForOrg(ctx, gateway.gatewayId, 'whatsapp'));
}
