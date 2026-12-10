import { and, eq } from 'drizzle-orm';
import { pluginOrgDisabled } from '$server/db/pg-plugin-org-schema';
import { withOrgCore, type OrgScope } from '$server/db/with-org-core';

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
