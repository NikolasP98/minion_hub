import { error } from '@sveltejs/kit';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { CoreCtx } from '$server/auth/core-ctx';
import { currentAmbientOrgTx } from '$server/db/ambient-org-tx';
import { getOrgTransactionDb } from '$server/db/pg-client';
import { applyOrgTxScope, withOrgCore, type CoreTx } from '$server/db/with-org-core';
import { lockStockWrite, assertStockModulesEnabledInTx } from './stock.service';
import {
  resolveFreshCapabilitiesReadOnlyInTransaction,
  resolveFreshOperatorCapabilitiesForWriteInTransaction,
  type FreshCapabilitySnapshot,
} from './rbac.service';
import { countNoticeProjectV1, countNoticeResolveV1 } from './inbox/count-observations';
import { emitHubEvent } from '$server/events/emit';
import {
  physicalCountConfirmationSchema,
  enterCountLines,
  nextCountDue,
  type CountLine,
  type PhysicalCountEvent,
} from '$lib/stock/physical-count-contracts';

export const countScheduleInput = z
  .object({
    name: z.string().trim().min(1).max(120),
    warehouseId: z.uuid(),
    itemIds: z.array(z.uuid()).min(1).max(100),
    intervalDays: z.number().int().min(1).max(366),
    firstDueAt: z.iso.datetime({ offset: true }),
    alertCapability: z.enum(['stock:edit', 'stock:manage']).default('stock:edit'),
  })
  .strict();
export const countEntryInput = physicalCountConfirmationSchema;
export interface CountSchedule {
  id: string;
  name: string;
  warehouse_id: string;
  item_ids: string[];
  interval_days: number;
  next_due_at: Date;
  alert_capability: 'stock:edit' | 'stock:manage';
  enabled: boolean;
}
export interface CountOccurrence {
  id: string;
  schedule_id: string;
  warehouse_id: string;
  due_at: Date;
  opened_at: Date;
  lines: CountLine[];
  revision: number;
  observed_at: Date | null;
  confirmed_at: Date | null;
  confirmed_by: string | null;
  alert_capability: 'stock:edit' | 'stock:manage';
}
export type CountDetail = CountOccurrence & { warehouse_name: string };

/** Live membership, Stock view, the counts page and `action`; `fresh` picks the locking or the lock-free authority read. */
async function requireCountAccess(
  ctx: CoreCtx,
  action: 'view' | 'edit' | 'manage',
  fresh: (orgId: string, profileId: string) => Promise<FreshCapabilitySnapshot>,
) {
  if (!ctx.profileId) throw error(401, 'Authentication required');
  let current: FreshCapabilitySnapshot;
  try {
    current = await fresh(ctx.tenantId, ctx.profileId);
  } catch (e) {
    if (e && typeof e === 'object' && 'code' in e && e.code === 'operator_principal_inactive')
      throw error(403, 'Stock membership required');
    throw e;
  }
  if (
    !current.capabilities.can('stock', 'view') ||
    !current.capabilities.can('stock.counts', 'view') ||
    !current.capabilities.can('stock', action)
  )
    throw error(403, 'Stock capability required');
}
/** Write admission: the Stock gate and the authority lock, held to commit. Reads use `readCounts`. */
async function admit(tx: CoreTx, ctx: CoreCtx, action: 'edit' | 'manage' | null) {
  const guard = await lockStockWrite(tx, ctx);
  try {
    await assertStockModulesEnabledInTx(tx, ctx, guard, ['stock']);
  } catch (e) {
    if (e && typeof e === 'object' && 'code' in e && e.code === 'module_disabled')
      throw error(404, 'Stock is switched off');
    throw e;
  }
  if (action)
    await requireCountAccess(ctx, action, (orgId, profileId) =>
      resolveFreshOperatorCapabilitiesForWriteInTransaction(tx, orgId, profileId),
    );
}
/** Count reads take no Stock gate and no authority lock, so they never queue behind a sale or a
 *  stock write: one read-only snapshot holds the module state, live access and the rows. */
async function readCounts<T>(ctx: CoreCtx, work: (tx: CoreTx) => Promise<T>): Promise<T> {
  // The RLS pool has one connection: end a shared request transaction before opening this one.
  const ambient = currentAmbientOrgTx();
  if (ambient && !ambient.closed) await ambient.release();
  return getOrgTransactionDb(ctx.db).transaction(
    async (tx) => {
      await applyOrgTxScope(tx, ctx.tenantId, ctx.profileId ?? null);
      const [state] = await tx.execute<{ enabled: boolean }>(
        sql`select enabled from app_modules where org_id=${ctx.tenantId} and module_id='stock'`,
      );
      if (state?.enabled === false) throw error(404, 'Stock is switched off');
      await requireCountAccess(ctx, 'view', (orgId, profileId) =>
        resolveFreshCapabilitiesReadOnlyInTransaction(tx, orgId, profileId),
      );
      return work(tx);
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}
export async function createCountSchedule(ctx: CoreCtx, raw: unknown): Promise<CountSchedule> {
  return saveCountSchedule(ctx, raw);
}
export async function updateCountSchedule(
  ctx: CoreCtx,
  id: string,
  raw: unknown,
): Promise<CountSchedule> {
  if (!z.uuid().safeParse(id).success) throw error(404, 'Count schedule not found');
  return saveCountSchedule(ctx, raw, id);
}
async function saveCountSchedule(ctx: CoreCtx, raw: unknown, id?: string): Promise<CountSchedule> {
  const input = countScheduleInput.parse(raw);
  if (new Set(input.itemIds).size !== input.itemIds.length)
    throw error(400, 'Duplicate count item');
  return withOrgCore(ctx, async (tx) => {
    await admit(tx, ctx, 'manage');
    const [total] = await tx.execute<{ n: number }>(
      sql`select count(*)::int as n from stk_count_schedules where org_id=${ctx.tenantId}`,
    );
    if (!id && total.n >= 100) throw error(409, 'Count schedule limit reached');
    const warehouses = await tx.execute(
      sql`select id from stk_warehouses where org_id=${ctx.tenantId} and id=${input.warehouseId}::uuid and archived_at is null`,
    );
    if (!warehouses[0]) throw error(404, 'Warehouse unavailable');
    const items = await tx.execute(
      sql`select id from stk_items where org_id=${ctx.tenantId} and id in (select jsonb_array_elements_text(${JSON.stringify(input.itemIds)}::jsonb)::uuid) and archived_at is null and is_stock_item`,
    );
    if (items.length !== input.itemIds.length) throw error(400, 'Count selection unavailable');
    if (id) {
      // Confirmed due instants are immutable identities, not reusable obligations.
      // An open occurrence keeps its own due time; edits then configure future work.
      const collision = await tx.execute(sql`select 1 from stk_count_occurrences c
        where c.org_id=${ctx.tenantId} and c.schedule_id=${id}::uuid
          and c.confirmed_at is not null and c.due_at=${new Date(input.firstDueAt)}
          and not exists(select 1 from stk_count_occurrences o
            where o.org_id=c.org_id and o.schedule_id=c.schedule_id and o.confirmed_at is null)`);
      if (collision.length)
        throw error(409, 'Count due time already confirmed; choose another due time');
      const rows = await tx.execute<
        CountSchedule & Record<string, unknown>
      >(sql`update stk_count_schedules s set name=${input.name},warehouse_id=${input.warehouseId}::uuid,item_ids=${JSON.stringify(input.itemIds)}::jsonb,interval_days=${input.intervalDays},alert_capability=${input.alertCapability},
        next_due_at=case when exists(select 1 from stk_count_occurrences o where o.org_id=s.org_id and o.schedule_id=s.id and o.confirmed_at is null) then s.next_due_at else ${new Date(input.firstDueAt)} end
        where s.org_id=${ctx.tenantId} and s.id=${id}::uuid returning *`);
      if (!rows[0]) throw error(404, 'Count schedule not found');
      return rows[0];
    }
    const rows = await tx.execute<
      CountSchedule & Record<string, unknown>
    >(sql`insert into stk_count_schedules
      (org_id,warehouse_id,name,item_ids,interval_days,next_due_at,alert_capability,created_by)
      values(${ctx.tenantId},${input.warehouseId}::uuid,${input.name},${JSON.stringify(input.itemIds)}::jsonb,${input.intervalDays},${new Date(input.firstDueAt)},${input.alertCapability},${ctx.profileId}::uuid) returning *`);
    return rows[0];
  });
}
export async function listCountSchedules(ctx: CoreCtx): Promise<CountSchedule[]> {
  return readCounts(ctx, (tx) => {
    return tx.execute<CountSchedule & Record<string, unknown>>(
      sql`select * from stk_count_schedules where org_id=${ctx.tenantId} order by next_due_at,id limit 100`,
    );
  });
}
export async function listCountOccurrences(ctx: CoreCtx): Promise<CountDetail[]> {
  return readCounts(ctx, (tx) => {
    return tx.execute<CountDetail & Record<string, unknown>>(
      sql`select o.*,w.name as warehouse_name from stk_count_occurrences o join stk_warehouses w on w.org_id=o.org_id and w.id=o.warehouse_id where o.org_id=${ctx.tenantId} order by o.confirmed_at nulls first,o.due_at,o.id limit 100`,
    );
  });
}
export async function getCountOccurrence(ctx: CoreCtx, id: string): Promise<CountDetail> {
  if (!z.uuid().safeParse(id).success) throw error(404, 'Count not found');
  return readCounts(ctx, async (tx) => {
    const rows = await tx.execute<CountDetail & Record<string, unknown>>(
      sql`select o.*,w.name as warehouse_name from stk_count_occurrences o join stk_warehouses w on w.org_id=o.org_id and w.id=o.warehouse_id where o.org_id=${ctx.tenantId} and o.id=${id}::uuid`,
    );
    if (!rows[0]) throw error(404, 'Count not found');
    return rows[0];
  });
}
function eventFor(
  ctx: CoreCtx,
  o: CountOccurrence,
  type: PhysicalCountEvent['type'],
): PhysicalCountEvent {
  return {
    type,
    schemaVersion: 1,
    orgId: ctx.tenantId,
    scheduleId: o.schedule_id,
    occurrenceId: o.id,
    dueAt: new Date(o.due_at).toISOString(),
    revision: o.revision,
  };
}
/** Level reconciliation on the existing jobs tick. Never opens a timer or calls a provider. */
export async function reconcilePhysicalCounts(ctx: CoreCtx, now = new Date()): Promise<number> {
  return withOrgCore(ctx, async (tx) => {
    const [state] = await tx.execute<{ enabled: boolean }>(
      sql`select enabled from app_modules where org_id=${ctx.tenantId} and module_id='stock'`,
    );
    if (state?.enabled === false) return 0;
    // Nothing to open: take no Stock gate. A due schedule whose count is already open has nothing
    // to write either (its notice was committed with it), so an open count costs the tick no lock.
    const due = await tx.execute(
      sql`select 1 from stk_count_schedules s where s.org_id=${ctx.tenantId} and s.enabled and s.next_due_at<=${now}
        and not exists(select 1 from stk_count_occurrences o where o.org_id=s.org_id and o.schedule_id=s.id and o.confirmed_at is null) limit 1`,
    );
    if (!due.length) return 0;
    await admit(tx, ctx, null);
    const schedules = await tx.execute<CountSchedule & Record<string, unknown>>(
      sql`select s.* from stk_count_schedules s join stk_warehouses w on w.org_id=s.org_id and w.id=s.warehouse_id and w.archived_at is null where s.org_id=${ctx.tenantId} and s.enabled and s.next_due_at<=${now} order by s.next_due_at,s.id limit 100 for update of s`,
    );
    let projected = 0;
    for (const s of schedules) {
      let [occurrence] = await tx.execute<CountOccurrence & Record<string, unknown>>(
        sql`select * from stk_count_occurrences where org_id=${ctx.tenantId} and schedule_id=${s.id}::uuid and confirmed_at is null`,
      );
      if (!occurrence) {
        const selected = await tx.execute<{ id: string; name: string; uom: string; qty: string }>(
          sql`select i.id,i.name,i.uom,coalesce(b.qty,0)::text as qty from stk_items i left join stk_bins b on b.org_id=i.org_id and b.item_id=i.id and b.warehouse_id=${s.warehouse_id}::uuid where i.org_id=${ctx.tenantId} and i.id in (select jsonb_array_elements_text(${JSON.stringify(s.item_ids)}::jsonb)::uuid) and i.archived_at is null and i.is_stock_item order by i.id`,
        );
        // An item archived after the schedule was saved leaves the count; the rest is still counted.
        if (selected.length !== s.item_ids.length)
          console.warn('[stock-counts] schedule has archived or non-stock items', {
            orgId: ctx.tenantId,
            scheduleId: s.id,
            selected: s.item_ids.length,
            countable: selected.length,
          });
        // TODO(handoff): when every item of a schedule is archived the count stays unopened and only
        // this log says so; show it on the schedule (or refuse the archive). Needs a proposal entry
        // in minion-meta `proposals/` next to spec 2026-12-30-stock-periodic-count-relationships.
        if (!selected.length) continue;
        const lines: CountLine[] = selected.map((i) => ({
          itemId: i.id,
          name: i.name,
          uom: i.uom,
          systemQty: i.qty,
          countedQty: null,
        }));
        [occurrence] = await tx.execute<CountOccurrence & Record<string, unknown>>(
          sql`insert into stk_count_occurrences(org_id,schedule_id,warehouse_id,due_at,opened_at,lines,alert_capability) values(${ctx.tenantId},${s.id}::uuid,${s.warehouse_id}::uuid,${s.next_due_at},${now},${JSON.stringify(lines)}::jsonb,${s.alert_capability}) returning *`,
        );
        await emitHubEvent(tx, eventFor(ctx, occurrence, 'stock.physical_count.due'));
      }
      const inserted = await countNoticeProjectV1.execute(
        tx,
        eventFor(ctx, occurrence, 'stock.physical_count.due'),
        occurrence.alert_capability,
      );
      if (inserted) projected++;
    }
    return projected;
  });
}
/** Confirmation records the observation only. Never calls submitEntry or creates checkpoints. */
export async function confirmPhysicalCount(
  ctx: CoreCtx,
  id: string,
  raw: unknown,
  now = new Date(),
): Promise<CountOccurrence> {
  if (!z.uuid().safeParse(id).success) throw error(404, 'Count not found');
  const input = countEntryInput.parse(raw);
  return withOrgCore(ctx, async (tx) => {
    await admit(tx, ctx, 'edit');
    const [o] = await tx.execute<CountOccurrence & Record<string, unknown>>(
      sql`select * from stk_count_occurrences where org_id=${ctx.tenantId} and id=${id}::uuid for update`,
    );
    if (!o) throw error(404, 'Count not found');
    let lines: CountLine[];
    try {
      lines = enterCountLines(o.lines, input.entries);
    } catch {
      throw error(400, 'Count quantities are invalid');
    }
    const observed = new Date(input.observedAt);
    if (observed > now || observed < new Date(o.opened_at))
      throw error(400, 'Count observation time invalid');
    if (o.confirmed_at) {
      if (
        o.revision === input.revision + 1 &&
        JSON.stringify(o.lines) === JSON.stringify(lines) &&
        new Date(o.observed_at!).getTime() === observed.getTime()
      )
        return o;
      throw error(409, 'Count already confirmed');
    }
    if (o.revision !== input.revision) throw error(409, 'Count revision changed');
    const [saved] = await tx.execute<CountOccurrence & Record<string, unknown>>(
      sql`update stk_count_occurrences set lines=${JSON.stringify(lines)}::jsonb,revision=revision+1,observed_at=${observed},confirmed_at=${now},confirmed_by=${ctx.profileId}::uuid where org_id=${ctx.tenantId} and id=${id}::uuid returning *`,
    );
    const [s] = await tx.execute<CountSchedule & Record<string, unknown>>(
      sql`select * from stk_count_schedules where org_id=${ctx.tenantId} and id=${o.schedule_id}::uuid for update`,
    );
    await tx.execute(
      sql`update stk_count_schedules set next_due_at=${nextCountDue(new Date(o.due_at), s.interval_days, now)} where org_id=${ctx.tenantId} and id=${s.id}::uuid`,
    );
    await countNoticeResolveV1.execute(tx, ctx.tenantId, id, now);
    await emitHubEvent(tx, eventFor(ctx, saved, 'stock.physical_count.confirmed'));
    return saved;
  });
}
