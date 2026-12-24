import { currentBuildChannel } from '$server/gateway-channel';
import { json } from '@sveltejs/kit';
import { pluginForChannel } from '$lib/plugins/channel-plugin';
import { requireAuth } from '$server/auth/authorize';
import { getCoreCtx, type CoreCtx } from '$server/auth/core-ctx';
import { PluginDisabledError, resolveOrgPluginState } from '$server/services/plugin-org.service';
import { requireOrgCapability } from '$server/services/rbac.service';

export function pluginDisabledResponse() {
  return json({ code: 'plugin_disabled' }, { status: 404 });
}

const channelActionRoutes: ReadonlyArray<[string, RegExp]> = [
  ['POST', /^\/api\/(?:messages\/send|crm\/contacts\/[^/]+\/message)$/],
  ['POST', /^\/api\/crm\/accounts$/],
  ['PATCH', /^\/api\/crm\/accounts$/],
  ['PATCH', /^\/api\/crm\/doors\/[^/]+$/],
  ['POST', /^\/api\/servers\/[^/]+\/channels(?:\/whatsapp-dev-copies|\/[^/]+\/qr)?$/],
  ['PUT', /^\/api\/servers\/[^/]+\/(?:channels\/[^/]+|provision\/config)$/],
  [
    'POST',
    /^\/api\/users\/[^/]+\/identities(?:\/(?:verify-request|verify-confirm|telegram\/start))?$/,
  ],
  ['GET', /^\/api\/users\/[^/]+\/identities\/claim\/[^/]+$/],
  ['POST', /^\/api\/(?:notifications\/rules|pulse\/settings)$/],
  ['PATCH', /^\/api\/notifications\/rules\/[^/]+$/],
  ['PUT', /^\/api\/(?:crm\/doors\/[^/]+\/follow-up|scheduling\/reminders\/config)$/],
];

/** Member capabilities can be evaluated in the active org's scope only. */
export function channelActionWithNoOrg(locals: App.Locals, path: string, method: string): boolean {
  return (
    !!locals.user &&
    !locals.tenantCtx &&
    !locals.orgId &&
    !locals.roleSimulation?.active &&
    channelActionRoutes.some(([verb, route]) => method === verb && route.test(path))
  );
}

export async function interactiveSendContext(locals: App.Locals): Promise<CoreCtx | null> {
  const user = requireAuth(locals);
  if (locals.tenantCtx || user.role === 'admin') await requireOrgCapability(locals, 'crm', 'edit');
  return getCoreCtx(locals);
}

export async function checkedChannelTarget(ctx: CoreCtx, channel: string): Promise<string | null> {
  return (await resolveCheckedChannelTarget(ctx, channel))?.gatewayId ?? null;
}

export async function resolveCheckedChannelTarget(ctx: CoreCtx, channel: string) {
  const { target, off } = await resolveOrgPluginState(ctx);
  const id = pluginForChannel(channel);
  if (id && off.includes(id)) throw new PluginDisabledError();
  return target;
}

/** Spec 208 D-J clarification: admission covers the request and execution gateways. */
export async function automationChannelsAllowed(
  ctx: CoreCtx,
  channels: readonly string[],
): Promise<boolean> {
  const ids = channels.map(pluginForChannel).filter((id): id is string => id !== undefined);
  if (!ids.length) return true;
  const request = await resolveOrgPluginState(ctx);
  if (ids.some((id) => request.off.includes(id))) return false;
  const execution =
    currentBuildChannel() === 'prd'
      ? request
      : await resolveOrgPluginState(ctx, { buildChannel: 'prd' });
  return execution.target !== null && !ids.some((id) => execution.off.includes(id));
}
