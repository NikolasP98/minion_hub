import { eq } from 'drizzle-orm';
import { error } from '@sveltejs/kit';
import { OperatorAuthorityError } from '$server/auth/active-operator-principal';
import { invalidateTags, tags } from '@minion-stack/cache';
import { versionedRead } from './org-data-version';
import { withOrgCore, withOrgCoreTransaction, type CoreTx } from '$server/db/with-org-core';
import { getOrgTransactionDb } from '$server/db/pg-client';
import type { CoreCtx } from '$server/auth/core-ctx';
import { appModules } from '$server/db/pg-modules-schema';
import { lockNavigationPolicy } from './nav-policy-lock';
import {
  cancelSusiiJobs,
  lockFinanceImport,
  resolveSusiiSyncNotices,
} from './finance-availability';
import { resolveFreshOperatorCapabilitiesForWriteInTransaction } from './rbac.service';
import {
  cancelAvailableStockWorkJobsTx,
  retireProspectiveStockWorkTx,
  stockWorkSwitchOnTx,
} from './stock-work-intents.service';

const moduleTags = (orgId: string) => tags.tenantDomain(orgId, 'modules');

/** Org module toggles — near-static, but read on virtually every request
 *  (route gates, API gates, bothEnabled). Kept per `shell` data version so a
 *  navigation costs one in-region version read instead of an org transaction. */
export async function listModuleStates(ctx: CoreCtx): Promise<Record<string, boolean>> {
  return versionedRead(ctx.tenantId, ['shell'], 'module-states', async () => {
    const rows = await withOrgCore(ctx, (tx) =>
      tx
        .select({ moduleId: appModules.moduleId, enabled: appModules.enabled })
        .from(appModules)
        .where(eq(appModules.orgId, ctx.tenantId)),
    );
    return Object.fromEntries(rows.map((r) => [r.moduleId, r.enabled]));
  });
}

export async function isModuleEnabled(ctx: CoreCtx, moduleId: string): Promise<boolean> {
  const states = await listModuleStates(ctx);
  return states[moduleId] ?? true; // absent = enabled
}

export async function bothEnabled(ctx: CoreCtx, a: string, b: string): Promise<boolean> {
  const states = await listModuleStates(ctx);
  return (states[a] ?? true) && (states[b] ?? true);
}

export async function setModuleEnabled(
  ctx: CoreCtx,
  moduleId: string,
  enabled: boolean,
  options: { requireOrganizationAdministrator?: boolean } = {},
): Promise<void> {
  const write = async (tx: CoreTx) => {
    if (options.requireOrganizationAdministrator) {
      if (!ctx.profileId) throw error(403, 'Organization administrator required');
      // The authority bridge acquires its locks in Stock → organization order.
      // Check current membership and restrictions before accepting the switch write.
      const authority = await resolveFreshOperatorCapabilitiesForWriteInTransaction(
        tx,
        ctx.tenantId,
        ctx.profileId,
      ).catch((cause: unknown) => {
        if (
          cause instanceof OperatorAuthorityError &&
          (cause.code === 'operator_principal_inactive' || cause.code === 'operator_scope_invalid')
        ) {
          throw error(403, 'Organization administrator required');
        }
        throw cause;
      });
      if (
        (authority.membershipRole !== 'owner' && authority.membershipRole !== 'admin') ||
        !authority.capabilities.can('settings', 'manage')
      ) {
        throw error(403, 'Organization administrator with settings:manage required');
      }
    } else {
      // Preserve the original navigation-policy lock for platform and internal callers.
      await lockNavigationPolicy(tx, ctx.tenantId);
    }
    const withdrawSusii = !enabled && (moduleId === 'finances' || moduleId === 'susii');
    if (withdrawSusii) await lockFinanceImport(tx, ctx.tenantId);
    const retireProspectiveStock =
      moduleId === 'stock' && (!enabled || !(await stockWorkSwitchOnTx(tx, ctx.tenantId)));
    await tx
      .insert(appModules)
      .values({ orgId: ctx.tenantId, moduleId, enabled, updatedAt: new Date() })
      .onConflictDoUpdate({
        target: [appModules.orgId, appModules.moduleId],
        set: { enabled, updatedAt: new Date() },
      });
    if (withdrawSusii) {
      await cancelSusiiJobs(tx, ctx.tenantId);
      await resolveSusiiSyncNotices(tx, ctx.tenantId);
    }
    return retireProspectiveStock ? retireProspectiveStockWorkTx(tx, ctx.tenantId) : [];
  };
  if (moduleId === 'stock') {
    await getOrgTransactionDb(ctx.db).transaction(async (tx) => {
      const retired = await withOrgCoreTransaction(ctx, tx, write);
      await cancelAvailableStockWorkJobsTx(tx, ctx.tenantId, retired);
    });
  } else {
    await withOrgCore(ctx, write);
  }
  await invalidateTags([...moduleTags(ctx.tenantId)]);
}
