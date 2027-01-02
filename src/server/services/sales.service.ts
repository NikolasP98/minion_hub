import { assertStatusChangeInTx, type Actor as WorkflowActor } from './workflow.service';
import { error } from '@sveltejs/kit';
import { and, desc, eq, sql } from 'drizzle-orm';
import { withOrgCore } from '$server/db/with-org-core';
import { salesOrders, type SalesOrder } from '$server/db/pg-sales-schema';
import { schedBookings, schedEventTypes } from '$server/db/pg-scheduling-schema';
import { finProducts } from '$server/db/pg-finance-schema';
import { nextSerialId } from './naming-series';
import { docAuditLog } from '$server/db/pg-activity-schema';
import type { CoreCtx } from '$server/auth/core-ctx';
import { StaleWriteError, staleGuard } from './errors';
import {
  simulatedMutationOwner,
  simulatedMutationPredicate,
} from '$server/auth/simulated-record-scope';

export type OrderStatus = 'draft' | 'confirmed' | 'invoiced' | 'cancelled';
export const ORDER_STATUSES: OrderStatus[] = ['draft', 'confirmed', 'invoiced', 'cancelled'];
const OPEN_ORDER = sql`status in ('draft','confirmed')`;

/**
 * The concrete document mapper: Booking → Sales Order (ERPNext get_mapped_doc
 * analog). Snapshots the booking's event-type product (price/description) and
 * carries the source_booking_id backref + party/contact links. Idempotent — one
 * order per booking (unique index); a second call returns the existing order.
 *
 * ponytail: a hand-written mapper for the one chain that matters beats a generic
 * mapping DSL. Add the next chain (e.g. Order → SUSII reconcile) as another
 * named function when it's needed.
 */
export async function createOrderFromBooking(ctx: CoreCtx, bookingId: string): Promise<SalesOrder> {
  const ownerId = simulatedMutationOwner(ctx, 'sales', 'create');
  return withOrgCore(ctx, async (tx) => {
    const [existing] = await tx
      .select()
      .from(salesOrders)
      .where(and(eq(salesOrders.orgId, ctx.tenantId), eq(salesOrders.sourceBookingId, bookingId)))
      .limit(1);
    if (existing) {
      if (ownerId && existing.ownerId !== ownerId) throw error(404, 'Order not found');
      return existing;
    }

    const [b] = await tx
      .select()
      .from(schedBookings)
      .where(and(eq(schedBookings.id, bookingId), eq(schedBookings.orgId, ctx.tenantId)))
      .limit(1);
    if (!b) throw new Error('booking not found');

    // Resolve the priced line from the event type's product (snapshot).
    const [et] = await tx
      .select({ title: schedEventTypes.title, productId: schedEventTypes.productId })
      .from(schedEventTypes)
      .where(eq(schedEventTypes.id, b.eventTypeId))
      .limit(1);
    const productId = b.productId ?? et?.productId ?? null;
    let unitPrice: string | null = null;
    let description = et?.title ?? b.title ?? 'Appointment';
    if (productId) {
      const [p] = await tx
        .select({ name: finProducts.name, unitPrice: finProducts.unitPrice })
        .from(finProducts)
        .where(and(eq(finProducts.id, productId), eq(finProducts.orgId, ctx.tenantId)))
        .limit(1);
      if (p) {
        unitPrice = p.unitPrice ?? null;
        description = p.name ?? description;
      }
    }

    const humanId = await nextSerialId(tx, ctx.tenantId, 'SO-.YYYY.-', new Date());
    const [order] = await tx
      .insert(salesOrders)
      .values({
        orgId: ctx.tenantId,
        humanId,
        sourceBookingId: b.id,
        ownerId,
        partyId: b.partyId ?? null,
        crmContactId: b.crmContactId ?? null,
        customerName: b.attendeeName ?? null,
        eventTypeId: b.eventTypeId,
        productId,
        description,
        quantity: '1',
        unitPrice,
        total: unitPrice, // qty 1 → total = unit price
      })
      .returning();
    return order;
  });
}

type OrderScope = { crmContactId?: string; ownerId?: string };

function scopedOrders(tenantId: string, filters: OrderScope) {
  return and(
    eq(salesOrders.orgId, tenantId),
    filters.crmContactId ? eq(salesOrders.crmContactId, filters.crmContactId) : undefined,
    filters.ownerId ? eq(salesOrders.ownerId, filters.ownerId) : undefined,
  );
}

export function listOrders(
  ctx: CoreCtx,
  f: OrderScope & { status?: OrderStatus | 'open'; limit?: number } = {},
): Promise<SalesOrder[]> {
  return withOrgCore(ctx, (tx) => {
    const status = f.status === 'open' ? OPEN_ORDER : f.status && eq(salesOrders.status, f.status);
    return tx
      .select()
      .from(salesOrders)
      .where(and(scopedOrders(ctx.tenantId, f), status))
      .orderBy(desc(salesOrders.createdAt))
      .limit(f.limit ?? 200);
  });
}

/** The latest page and the totals for its full, authorized open set. */
export function listOrdersWithOpenTotals(
  ctx: CoreCtx,
  filters: OrderScope = {},
): Promise<{ orders: SalesOrder[]; stats: { open: number; committed: number } }> {
  return withOrgCore(ctx, async (tx) => {
    const scope = scopedOrders(ctx.tenantId, filters);
    const orders = await tx
      .select()
      .from(salesOrders)
      .where(scope)
      .orderBy(desc(salesOrders.createdAt))
      .limit(200);
    const [totals] = await tx
      .select({
        open: sql<number>`count(*)::int`,
        committed: sql<string>`coalesce(sum(${salesOrders.total}), 0)`,
      })
      .from(salesOrders)
      .where(and(scope, OPEN_ORDER));
    return {
      orders,
      stats: { open: totals?.open ?? 0, committed: Number(totals?.committed ?? 0) },
    };
  });
}

/** Single order by id (detail page). A scoped caller only opens orders they own. */
export async function getOrder(
  ctx: CoreCtx,
  id: string,
  ownerId?: string,
): Promise<SalesOrder | null> {
  const [row] = await withOrgCore(ctx, (tx) =>
    tx
      .select()
      .from(salesOrders)
      .where(
        and(
          eq(salesOrders.id, id),
          eq(salesOrders.orgId, ctx.tenantId),
          ...(ownerId ? [eq(salesOrders.ownerId, ownerId)] : []),
        ),
      )
      .limit(1),
  );
  return row ?? null;
}

/** Open-order count for an entity — powers the Connections panel Sales group. */
export async function orderCountForContact(ctx: CoreCtx, contactId: string): Promise<number> {
  const [row] = await withOrgCore(ctx, (tx) =>
    tx
      .select({ n: sql<number>`count(*)::int` })
      .from(salesOrders)
      .where(
        and(
          eq(salesOrders.orgId, ctx.tenantId),
          eq(salesOrders.crmContactId, contactId),
          OPEN_ORDER,
        ),
      ),
  );
  return Number(row?.n ?? 0);
}

/**
 * Status rollup (ERPNext-style): flip open Sales Orders to 'invoiced' when a
 * matching SUSII invoice appears. Matches by the shared party spine (the
 * fin_client → party link the backfill established), an issue date at/after the
 * order, and an amount within tolerance.
 *
 * Owner rule (2026-12-31): the order closest to the invoice date takes it, in
 * calendar days. The closest pair is settled first, one invoice to one order; an
 * order with a price goes before one without, and the older order wins a tie.
 * An order staff set to 'invoiced' by hand stores no reference, so it competes
 * too: it uses up its invoice and is never written to. An invoice an order
 * already references is not matched again, also when that order was reopened.
 *
 * ponytail ceiling: a party+amount+window heuristic, not a line-item
 * reconciliation. SUSII invoices bundle taxes/multiple procedures, so the 5%
 * amount tolerance will miss some — those stay 'confirmed' and can be flipped by
 * hand on /sales. Upgrade path: match on invoice line items once we map
 * event-type products → SUSII product codes.
 */
export async function reconcileOrdersToInvoices(ctx: CoreCtx): Promise<void> {
  const ownerId = simulatedMutationOwner(ctx, 'sales', 'edit');
  const ownership = ownerId ? sql`and so.owner_id=${ownerId}::uuid` : sql``;
  await withOrgCore(ctx, async (tx) => {
    // A transaction-scoped org lock lets the next run see every committed
    // claim before selecting candidates. All invoice claim writers use this path.
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify(['sales-invoice-claim', ctx.tenantId])}, 0))`,
    );
    const pairs = (await tx.execute(sql`
      select so.id as order_id, so.status, fi.provider_ref
      from sales_orders so
      join fin_clients fc on fc.org_id = so.org_id and fc.party_id = so.party_id
      join fin_invoices fi on fi.org_id = so.org_id and fi.client_id = fc.id
      cross join (select coalesce(
        (select f.timezone from fin_settings f where f.org_id = ${ctx.tenantId}), 'America/Lima') as tz) o
      -- Calendar days from order to invoice. SUNAT gives a date without a time, stored as midnight UTC.
      cross join lateral (select
        (fi.issued_at at time zone case fi.provider when 'sunat-sire' then 'UTC' else o.tz end)::date
        - (so.created_at at time zone o.tz)::date as days) gap
      where so.org_id = current_setting('app.current_org_id', true)
        and (so.status in ('draft','confirmed')
             or (so.status = 'invoiced' and so.invoice_provider_ref is null))
        and so.party_id is not null
        and fi.provider in ('susii', 'sunat-sire')
        and fi.shadowed = false
        and fi.status is distinct from 'void'
        and gap.days between -1 and 60
        and (so.total is null
             or abs(coalesce(fi.total,0) - coalesce(so.total,0)) <= greatest(coalesce(so.total,0) * 0.05, 1))
        and not exists (
          select 1 from sales_orders s2
          where s2.org_id = so.org_id and s2.invoice_provider_ref = fi.provider_ref
        )
      order by
        so.total is null,
        abs(gap.days),
        so.created_at, so.id, fi.issued_at, fi.id
    `)) as unknown as { order_id: string; status: OrderStatus; provider_ref: string }[];

    const taken = new Set<string>();
    const matches: { order_id: string; provider_ref: string }[] = [];
    for (const { order_id, status, provider_ref } of pairs) {
      if (taken.has(`order:${order_id}`) || taken.has(`invoice:${provider_ref}`)) continue;
      taken.add(`order:${order_id}`).add(`invoice:${provider_ref}`);
      if (status !== 'invoiced') matches.push({ order_id, provider_ref });
    }
    if (!matches.length) return;
    await tx.execute(sql`
      update sales_orders so
      set status = 'invoiced', invoice_provider_ref = match.provider_ref, updated_at = now()
      from jsonb_to_recordset(${JSON.stringify(matches)}::text::jsonb)
        as match(order_id uuid, provider_ref text)
      where so.id = match.order_id
        and so.org_id = current_setting('app.current_org_id', true)
        and so.status in ('draft','confirmed')
        ${ownership}
    `);
  });
}

export async function setOrderStatus(
  ctx: CoreCtx,
  id: string,
  status: OrderStatus,
  actor: { id: string | null; name: string | null } = { id: null, name: null },
  expectedUpdatedAt?: Date,
  workflowActor?: WorkflowActor,
): Promise<SalesOrder | null> {
  const ownership = simulatedMutationPredicate(ctx, 'sales', 'edit', salesOrders.ownerId);
  return withOrgCore(ctx, async (tx) => {
    const [cur] = await tx
      .select()
      .from(salesOrders)
      .where(and(eq(salesOrders.id, id), eq(salesOrders.orgId, ctx.tenantId), ownership))
      .for('update')
      .limit(1);
    if (!cur) return null;
    if (workflowActor)
      await assertStatusChangeInTx(tx, ctx, 'sales_order', cur, status, workflowActor);
    const [row] = await tx
      .update(salesOrders)
      .set({ status, updatedAt: new Date() })
      .where(
        and(
          eq(salesOrders.id, id),
          eq(salesOrders.orgId, ctx.tenantId),
          staleGuard(salesOrders.updatedAt, expectedUpdatedAt),
          ownership,
        ),
      )
      .returning();
    if (!row) {
      if (expectedUpdatedAt) throw new StaleWriteError(cur);
      return null;
    }
    if (cur.status !== status) {
      await tx.insert(docAuditLog).values({
        orgId: ctx.tenantId,
        refType: 'sales_order',
        refId: id,
        op: 'status',
        changes: [{ field: 'status', label: 'Status', old: cur.status, new: status }],
        actorId: actor.id,
        actorName: actor.name,
      });
    }
    return row ?? null;
  });
}
