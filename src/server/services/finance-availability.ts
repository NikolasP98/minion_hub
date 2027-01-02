import { error } from '@sveltejs/kit';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { resolveModuleAvailability } from '$lib/modules/availability';
import type { CoreCtx } from '$server/auth/core-ctx';
import { appModules } from '$server/db/pg-modules-schema';
import { finSyncJobs } from '$server/db/pg-finance-schema';
import { appNotifications } from '$server/db/pg-inbox-schema';
import { withOrgCore, type CoreTx } from '$server/db/with-org-core';

export function lockFinanceImport(tx: CoreTx, orgId: string) {
  return tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${'finance-import:' + orgId}, 0))`,
  );
}

/** Read the durable switch state, including when a job is detached from its original request. */
export function isSusiiEnabled(ctx: CoreCtx, tx?: CoreTx): Promise<boolean> {
  const read = async (reader: CoreTx) => {
    const rows = await reader
      .select({ id: appModules.moduleId, enabled: appModules.enabled })
      .from(appModules)
      .where(
        and(
          eq(appModules.orgId, ctx.tenantId),
          inArray(appModules.moduleId, ['finances', 'susii']),
        ),
      );
    return resolveModuleAvailability('susii', {
      kind: undefined,
      moduleStates: Object.fromEntries(rows.map(({ id, enabled }) => [id, enabled])),
    });
  };
  return tx ? read(tx) : withOrgCore(ctx, read);
}

export async function requireFinanceProvider(ctx: CoreCtx, provider: string, tx?: CoreTx) {
  if (provider === 'susii' && !(await isSusiiEnabled(ctx, tx))) {
    throw error(404, 'Finance source unavailable');
  }
}

/** Caller holds the Finance import lock, so an old worker cannot save after this write. */
export async function cancelSusiiJobs(tx: CoreTx, orgId: string) {
  await tx
    .update(finSyncJobs)
    .set({
      status: 'cancelled',
      cancelRequested: true,
      finishedAt: sql`now()`,
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(finSyncJobs.orgId, orgId),
        eq(finSyncJobs.provider, 'susii'),
        inArray(finSyncJobs.status, ['queued', 'running']),
      ),
    );
}

export async function resolveSusiiSyncNotices(tx: CoreTx, orgId: string) {
  await tx
    .update(appNotifications)
    .set({ resolvedAt: sql`now()` })
    .where(
      and(
        eq(appNotifications.orgId, orgId),
        eq(appNotifications.kind, 'finance.sync_failed'),
        eq(appNotifications.subjectId, 'susii'),
        isNull(appNotifications.resolvedAt),
      ),
    );
}
