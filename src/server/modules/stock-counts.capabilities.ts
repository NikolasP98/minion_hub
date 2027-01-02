import { sql, type SQLWrapper } from 'drizzle-orm';
import type { getCoreDb } from '$server/db/pg-client';
import type { CoreCtx } from '$server/auth/core-ctx';
import type { PhysicalCountConfirmation } from '$lib/stock/physical-count-contracts';

/** Stock owns source queries. Consumers depend on this versioned capability, never its tables. */
export const stockCountReadV1 = {
  id: 'stock.physical_count.read',
  version: 1,
  async execute(ctx: CoreCtx, occurrenceId: string) {
    const { getCountOccurrence } = await import('$server/services/stock-physical-counts');
    return getCountOccurrence(ctx, occurrenceId);
  },
  /** Compose into the caller's RLS-scoped feed query so pagination and badge counts agree. */
  noticeEligible(orgColumn: SQLWrapper, occurrenceColumn: SQLWrapper) {
    return sql`not exists (select 1 from app_modules cm where cm.org_id=${orgColumn} and cm.module_id='stock' and not cm.enabled)
      and exists(select 1 from stk_count_occurrences co
        join stk_count_schedules cs on cs.org_id=co.org_id and cs.id=co.schedule_id
        join stk_warehouses cw on cw.org_id=co.org_id and cw.id=co.warehouse_id and cw.archived_at is null
        where co.org_id=${orgColumn} and co.id::text=${occurrenceColumn} and co.confirmed_at is null and cs.enabled)`;
  },
} as const;

export const stockCountConfirmV1 = {
  id: 'stock.physical_count.confirm',
  version: 1,
  async execute(ctx: CoreCtx, occurrenceId: string, input: PhysicalCountConfirmation) {
    const { confirmPhysicalCount } = await import('$server/services/stock-physical-counts');
    return confirmPhysicalCount(ctx, occurrenceId, input);
  },
} as const;

/** The durable level reconciliation: opens due counts and their notices under the Stock gate. */
export const stockCountReconcileV1 = {
  id: 'stock.physical_count.reconcile',
  version: 1,
  async execute(ctx: CoreCtx, now?: Date) {
    const { reconcilePhysicalCounts } = await import('$server/services/stock-physical-counts');
    return reconcilePhysicalCounts(ctx, now);
  },
} as const;

/** Organizations the jobs tick must visit for counts, read on the tick's own unscoped handle. */
export const stockCountScheduledOrgsV1 = {
  id: 'stock.physical_count.scheduled_orgs',
  version: 1,
  async execute(db: ReturnType<typeof getCoreDb>): Promise<string[]> {
    const rows = (await db.execute(
      sql`select distinct org_id from stk_count_schedules where enabled`,
    )) as unknown as Array<{ org_id: string }>;
    return rows.map((r) => r.org_id);
  },
} as const;
