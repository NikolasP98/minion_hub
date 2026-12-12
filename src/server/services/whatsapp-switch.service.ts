import { error } from '@sveltejs/kit';
import { getCoreCtx } from '$server/auth/core-ctx';
import type { CoreCtx, ServerCtx } from '$server/auth/core-ctx';
import { resolveWhatsAppPageTarget } from './whatsapp-page.service';
import { isPluginDisabledForOrg } from './plugin-org.service';
import { getChannel } from './channel.service';

/**
 * The organisation's WhatsApp switch, read the one way the Hub reads it: the persisted
 * `plugin_org_disabled` row for (organisation, gateway of the build channel, 'whatsapp'),
 * which `POST /api/plugins/whatsapp/toggle` writes. Absent row, or no gateway for the
 * channel, means on (the gateway's fail-open default). Owner rule (spec 168): with it off,
 * the Hub shows no WhatsApp settings, pairing, diagnostics, chats or composers; the
 * admin control in Settings → Plugins stays.
 */
export async function whatsAppEnabledForCtx(ctx: Pick<CoreCtx, 'db' | 'tenantId'>) {
  return (await resolveWhatsAppPageTarget(ctx)).status !== 'plugin_disabled';
}

/** As above from request locals; no organisation (signed out, no tenant) reads as on. */
export async function whatsAppEnabledFor(locals: App.Locals): Promise<boolean> {
  const ctx = await getCoreCtx(locals);
  return ctx ? whatsAppEnabledForCtx(ctx) : true;
}

/** A WhatsApp-only route or action: 404 when the organisation has WhatsApp off. */
export async function requireWhatsAppEnabled(locals: App.Locals): Promise<void> {
  if (!(await whatsAppEnabledFor(locals))) error(404, 'Not found');
}

/** Channel ids a mixed surface (dock, CRM, timelines) leaves out for this organisation. */
export async function hiddenChannelsFor(locals: App.Locals): Promise<string[]> {
  return (await whatsAppEnabledFor(locals)) ? [] : ['whatsapp'];
}

/**
 * The same switch for a route that names its gateway (`/api/servers/[id]/…`): the persisted
 * row for (organisation, that gateway, 'whatsapp'), so OFF is per organisation and target.
 */
export async function whatsAppOffOnGateway(
  ctx: Pick<CoreCtx, 'db' | 'tenantId'> & { gatewayId: string },
) {
  return isPluginDisabledForOrg(ctx, ctx.gatewayId, 'whatsapp');
}

/** A route on one channel row of a gateway: 404 when it is a WhatsApp account there and the switch is off. */
export async function requireChannelShown(ctx: ServerCtx, channelId: string): Promise<void> {
  const channel = await getChannel(ctx, channelId);
  if (channel?.type === 'whatsapp' && (await whatsAppOffOnGateway(ctx)))
    error(404, 'Channel not found');
}
