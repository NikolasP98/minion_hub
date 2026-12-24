import { and, eq } from 'drizzle-orm';
import { pluginOrgDisabled } from '$server/db/pg-plugin-org-schema';
import { withOrgCore, type OrgScope } from '$server/db/with-org-core';
import { currentBuildChannel } from '$server/gateway-channel';
import { resolveOrgChannelTarget } from './gateway-lease.service';
import type { GatewayChannel } from './gateway.pg.service';
import { pluginForChannel } from '$lib/plugins/channel-plugin';

export class PluginDisabledError extends Error {
  constructor() {
    super('plugin_disabled');
  }
}

/**
 * One organisation's switch for one plugin on one gateway (spec 168 FR-01).
 * An absent row, or `disabled = false`, means enabled — the gateway's fail-open
 * semantics. Reads under the caller's org scope, so RLS keeps it to their own row.
 */
export async function isPluginDisabledForOrg(
  ctx: Pick<OrgScope, 'db' | 'tenantId'>,
  gatewayId: string,
  pluginId: string,
): Promise<boolean> {
  const rows = await withOrgCore(ctx, (tx) =>
    tx
      .select({ disabled: pluginOrgDisabled.disabled })
      .from(pluginOrgDisabled)
      .where(
        and(
          eq(pluginOrgDisabled.orgId, ctx.tenantId),
          eq(pluginOrgDisabled.gatewayId, gatewayId),
          eq(pluginOrgDisabled.pluginId, pluginId),
        ),
      )
      .limit(1),
  );
  return rows[0]?.disabled === true;
}

export async function listOffPluginIds(
  ctx: Pick<OrgScope, 'db' | 'tenantId'>,
  gatewayId: string,
): Promise<string[]> {
  const rows = await withOrgCore(ctx, (tx) =>
    tx
      .select({ pluginId: pluginOrgDisabled.pluginId })
      .from(pluginOrgDisabled)
      .where(
        and(
          eq(pluginOrgDisabled.orgId, ctx.tenantId),
          eq(pluginOrgDisabled.gatewayId, gatewayId),
          eq(pluginOrgDisabled.disabled, true),
        ),
      ),
  );
  return rows.map(({ pluginId }) => pluginId);
}

/** Background callers supply their build channel and handle a missing target. */
export async function resolveOrgPluginState(
  ctx: Pick<OrgScope, 'db' | 'tenantId'>,
  { buildChannel = currentBuildChannel() }: { buildChannel?: GatewayChannel } = {},
) {
  const target = await resolveOrgChannelTarget(ctx.tenantId, buildChannel);
  return { target, off: target ? await listOffPluginIds(ctx, target.gatewayId) : [] };
}

/** Check a channel on the explicitly addressed server-route gateway. */
export async function assertChannelOn(
  ctx: Pick<OrgScope, 'db' | 'tenantId'>,
  channel: string,
  gatewayId: string | null,
): Promise<void> {
  const pluginId = pluginForChannel(channel);
  if (gatewayId && pluginId && (await isPluginDisabledForOrg(ctx, gatewayId, pluginId))) {
    throw new PluginDisabledError();
  }
}
