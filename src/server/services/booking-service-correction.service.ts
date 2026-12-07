import { randomUUID } from 'node:crypto';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { CoreCtx } from '$server/auth/core-ctx';
import { getOrgTransactionDb } from '$server/db/pg-client';
import { withOrgCore, withOrgCoreTransaction, type CoreTx } from '$server/db/with-org-core';
import { appModules } from '$server/db/pg-modules-schema';
import { finProducts } from '$server/db/pg-finance-schema';
import { posSettings, posTicketLines, posTickets } from '$server/db/pg-pos-schema';
import {
  schedBookings,
  schedBookingProducts,
  schedBookingStatusLog,
  schedEventTypes,
  type SchedBooking,
} from '$server/db/pg-scheduling-schema';
import { stkCorrections, stkItems, type StkCorrection } from '$server/db/pg-schema/stock';
import {
  isLiveBookingStatus,
  RETIRED_SERVICE_STATUS,
} from '$lib/components/scheduling/booking-lifecycle';
import { instantDateKey } from '$lib/time/zoned';
import { recordAuditInTx } from './activity.service';
import {
  BookingCorrectionError,
  admitCorrectionPrice,
  correctionTarget,
  correctionWindow,
  type BookingCorrectionTarget,
} from './booking-service-correction.logic';
import {
  applyBookingCorrectionStockInTx,
  planBookingCorrectionStockInTx,
} from './booking-service-correction-stock';
import {
  resolveFreshCapabilitiesReadOnlyInTransaction,
  resolveFreshOperatorCapabilitiesForWriteInTransaction,
  type FreshCapabilitySnapshot,
} from './rbac.service';
import { lockStockWrite, StockError } from './stock.service';
import { active } from './stock-corrections.service';
import { canonicalJson, parseReason, sha256Hex } from './stock-corrections.logic';
import { isTicketPeriodLocked } from './pos/period-locks';
import { lockPosIdentityShared, lockPosSettingsShared } from './pos/lock-key';
import { issuedAtSaleOf, issuedTwiceOf, sameClientInTx } from './pos/sale-appointments';
import { lineIssuedAtSaleInTx } from './pos.service';
import type { Actor } from './pos/actor';
import { consumeUnlockInTx, personActor, recordLockFor } from './record-locks.service';
import { stockCheckpointTimeZone } from './stock-checkpoints';
import { StockRecipeChoiceRequired } from './stock-accruals.service';
import { setBookingStatusInTx } from './scheduling-bookings.service';

const KIND = 'booking_service';
const SOURCE = 'sched_booking';
const DEFAULT_WINDOW_HOURS = 24;

const receiptEvidence = z.strictObject({
  mode: z.enum(['in_place', 'adopt']),
  originalBookingId: z.uuid(),
  survivingBookingId: z.uuid(),
  previousTitle: z.string().nullable(),
  nextTitle: z.string(),
  saleLine: z
    .strictObject({
      lineId: z.uuid(),
      ticketId: z.uuid(),
      humanId: z.string().nullable(),
      money: z.strictObject({ unitPrice: z.string(), discount: z.string(), total: z.string() }),
      currency: z.string(),
      action: z.enum(['keep', 'link', 'substitute', 'move', 'move_and_substitute']),
    })
    .nullable(),
  reversedEntryId: z.uuid().nullable(),
  issuedEntryId: z.uuid().nullable(),
  retainedEntryId: z.uuid().nullable(),
  stockLines: z
    .array(
      z.strictObject({
        itemId: z.uuid(),
        itemName: z.string(),
        qty: z.string(),
        action: z.enum(['reverse', 'issue', 'retain', 'reserve']),
      }),
    )
    .optional(),
});

function hash(input: unknown) {
  return sha256Hex(canonicalJson({ domain: KIND, schemaVersion: 1, input }));
}

function requireProfile(ctx: CoreCtx): string {
  if (!ctx.profileId || !z.uuid().safeParse(ctx.profileId).success)
    throw new BookingCorrectionError('forbidden');
  return ctx.profileId;
}

function assertEdit(caps: FreshCapabilitySnapshot) {
  if (!caps.capabilities.can('scheduling', 'edit')) throw new BookingCorrectionError('forbidden');
}

function readOnly<T>(ctx: CoreCtx, fn: (tx: CoreTx) => Promise<T>): Promise<T> {
  return getOrgTransactionDb(ctx.db).transaction(async (tx) => {
    await tx.execute(sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`);
    return withOrgCoreTransaction(ctx, tx, fn);
  });
}

async function readBookings(tx: CoreTx, org: string, ids: string[], lock: boolean) {
  const query = tx
    .select()
    .from(schedBookings)
    .where(and(eq(schedBookings.orgId, org), inArray(schedBookings.id, ids)))
    .orderBy(schedBookings.id);
  const rows = await (lock ? query.for('update') : query);
  return new Map(rows.map((row) => [row.id, row]));
}

function groupId(booking: SchedBooking) {
  const group = (booking.metadata as { groupId?: unknown } | null)?.groupId;
  return typeof group === 'string' && group ? group : null;
}

async function serviceTarget(
  tx: CoreTx,
  org: string,
  target: BookingCorrectionTarget,
  replacement: SchedBooking | null,
  lock: boolean,
) {
  let productId: string | null;
  let eventTypeId: string | undefined;
  if (target.mode === 'adopt') {
    productId = replacement?.productId ?? null;
    eventTypeId = replacement?.eventTypeId;
  } else if ('toProductId' in target) {
    productId = target.toProductId;
    const choices = await tx
      .select({ id: schedEventTypes.id })
      .from(schedEventTypes)
      .where(
        and(
          eq(schedEventTypes.orgId, org),
          eq(schedEventTypes.productId, productId),
          eq(schedEventTypes.active, true),
        ),
      )
      .limit(2);
    if (choices.length !== 1)
      throw new BookingCorrectionError('manual_review', { cause: 'ambiguous_event_type' });
    eventTypeId = choices[0]?.id;
  } else {
    productId = null;
    eventTypeId = target.toEventTypeId;
  }
  if (!eventTypeId) throw new BookingCorrectionError('manual_review');
  const eventTypeQuery = tx
    .select()
    .from(schedEventTypes)
    .where(
      and(
        eq(schedEventTypes.orgId, org),
        eq(schedEventTypes.id, eventTypeId),
        eq(schedEventTypes.active, true),
      ),
    );
  const [eventType] = await (lock ? eventTypeQuery.for('share') : eventTypeQuery);
  productId ??= eventType?.productId ?? null;
  if (!eventType || !productId)
    throw new BookingCorrectionError('manual_review', { cause: 'not_a_mapped_service' });
  const productQuery = tx
    .select({ id: finProducts.id, name: finProducts.name, unitPrice: finProducts.unitPrice })
    .from(finProducts)
    .where(
      and(
        eq(finProducts.orgId, org),
        eq(finProducts.id, productId),
        eq(finProducts.active, true),
        eq(finProducts.kind, 'service'),
      ),
    );
  const [product] = await (lock ? productQuery.for('share') : productQuery);
  if (!product)
    throw new BookingCorrectionError('manual_review', { cause: 'not_an_active_service' });
  return {
    productId,
    eventTypeId,
    title: eventType.title,
    catalogName: product.name,
    unitPrice: product.unitPrice,
  };
}

async function saleCandidates(tx: CoreTx, org: string, ids: string[], explicitId?: string) {
  return tx
    .select({ line: posTicketLines, ticket: posTickets })
    .from(posTicketLines)
    .innerJoin(
      posTickets,
      and(eq(posTickets.id, posTicketLines.ticketId), eq(posTickets.orgId, org)),
    )
    .where(
      and(
        eq(posTicketLines.orgId, org),
        sql`(
      (${inArray(posTicketLines.bookingId, ids)} and ${posTickets.status} = 'submitted')
      ${explicitId ? sql`or ${posTicketLines.id} = ${explicitId}` : sql``}
    )`,
      ),
    )
    .orderBy(posTicketLines.id);
}

async function planSale(
  tx: CoreTx,
  ctx: CoreCtx,
  original: SchedBooking,
  replacement: SchedBooking | null,
  service: Awaited<ReturnType<typeof serviceTarget>>,
  selection: BookingCorrectionTarget,
) {
  const org = ctx.tenantId;
  const keep = replacement ?? original;
  const ids = replacement ? [original.id, replacement.id] : [original.id];
  const candidates = await saleCandidates(tx, org, ids, selection.ticketLineId);
  const live = candidates.filter(({ line }) => line.bookingId && ids.includes(line.bookingId));
  if (
    replacement &&
    live.some(({ line }) => line.bookingId === original.id && line.kind !== 'service')
  )
    throw new BookingCorrectionError('line_not_linkable');
  const billable = live.filter(({ line }) => line.kind === 'service');
  if (billable.length > 1) throw new BookingCorrectionError('line_not_linkable');
  const explicit = candidates.find(({ line }) => line.id === selection.ticketLineId);
  if (
    selection.ticketLineId &&
    (!explicit || (billable.length && billable[0]?.line.id !== explicit.line.id))
  )
    throw new BookingCorrectionError('line_not_linkable');
  const match = explicit ?? billable[0];
  if (!match) {
    // Do not silently leave a sold service in the scheduling tray. Ask the
    // operator to pick it explicitly, independently of the booking's name.
    if (keep.crmContactId || keep.partyId) {
      const possible = await tx
        .select({
          ticket: posTickets,
          lineId: posTicketLines.id,
          modifiers: posTicketLines.modifiers,
        })
        .from(posTicketLines)
        .innerJoin(
          posTickets,
          and(eq(posTickets.id, posTicketLines.ticketId), eq(posTickets.orgId, org)),
        )
        .where(
          and(
            eq(posTicketLines.orgId, org),
            eq(posTickets.status, 'submitted'),
            eq(posTicketLines.kind, 'service'),
            isNull(posTicketLines.bookingId),
            isNull(posTicketLines.planId),
            isNull(posTicketLines.redemptionId),
            eq(posTicketLines.finProductId, service.productId),
            sql`abs(extract(epoch from (${posTickets.submittedAt} - ${original.startTime.toISOString()}::timestamptz))) <= 86400`,
          ),
        );
      const zone = possible.length ? await stockCheckpointTimeZone(tx, org) : '';
      let candidate: { lineId: string; ticketLabel: string } | null = null;
      for (const { ticket, lineId, modifiers } of possible)
        if (
          instantDateKey(original.startTime, zone) === instantDateKey(ticket.submittedAt, zone) &&
          (await sameClientInTx(tx, org, keep, ticket))
        ) {
          // A plausible but unsupported or second matching line means we
          // cannot resolve the charge in this limited correction flow.
          if (candidate || !Array.isArray(modifiers) || modifiers.length)
            throw new BookingCorrectionError('line_not_linkable', {
              cause: 'ambiguous_sold_service',
            });
          candidate = { lineId, ticketLabel: ticket.humanId ?? '' };
        }
      if (candidate)
        throw new BookingCorrectionError('line_not_linkable', {
          cause: 'select_sold_service',
          ...candidate,
        });
    }
    return null;
  }
  const { line, ticket } = match;
  const alreadyTarget = line.finProductId === service.productId;
  if (
    ticket.status !== 'submitted' ||
    line.kind !== 'service' ||
    !line.finProductId ||
    line.planId ||
    line.redemptionId ||
    (line.bookingId && !ids.includes(line.bookingId)) ||
    !Array.isArray(line.modifiers) ||
    line.modifiers.length ||
    !(await sameClientInTx(tx, org, keep, ticket))
  )
    throw new BookingCorrectionError('line_not_linkable');
  if (!line.bookingId) {
    const zone = await stockCheckpointTimeZone(tx, org);
    if (
      !(keep.partyId || keep.crmContactId) ||
      !alreadyTarget ||
      instantDateKey(original.startTime, zone) !== instantDateKey(ticket.submittedAt, zone)
    )
      throw new BookingCorrectionError('line_not_linkable');
  }
  const money = (() => {
    try {
      return admitCorrectionPrice({ line, alreadyTarget, targetUnitPrice: service.unitPrice });
    } catch (e) {
      if (e instanceof BookingCorrectionError)
        throw new BookingCorrectionError(e.code, { ticketId: ticket.id });
      throw e;
    }
  })();
  if (
    issuedAtSaleOf(original.metadata) ||
    issuedTwiceOf(original.metadata) ||
    (replacement &&
      (issuedAtSaleOf(replacement.metadata) || issuedTwiceOf(replacement.metadata))) ||
    (await lineIssuedAtSaleInTx(tx, ctx, ticket, line))
  )
    throw new BookingCorrectionError('manual_review', {
      cause: 'sale_owned_stock',
      ticketId: ticket.id,
    });
  const action: NonNullable<z.input<typeof receiptEvidence>['saleLine']>['action'] = !line.bookingId
    ? 'link'
    : line.bookingId !== keep.id
      ? alreadyTarget
        ? 'move'
        : 'move_and_substitute'
      : alreadyTarget
        ? 'keep'
        : 'substitute';
  return {
    line,
    ticket,
    alreadyTarget,
    view: {
      lineId: line.id,
      ticketId: ticket.id,
      humanId: ticket.humanId,
      money,
      currency: ticket.currency,
      action,
    },
  };
}

async function eligibility(
  tx: CoreTx,
  ctx: CoreCtx,
  caps: FreshCapabilitySnapshot,
  original: SchedBooking,
  replacement: SchedBooking | null,
  saleDate: Date | undefined,
  now: Date,
) {
  const org = ctx.tenantId;
  const modules = await tx
    .select({ module: appModules.moduleId })
    .from(appModules)
    .where(
      and(
        eq(appModules.orgId, org),
        eq(appModules.enabled, false),
        inArray(appModules.moduleId, ['scheduling', 'pos', 'stock']),
      ),
    );
  if (modules.length) throw new BookingCorrectionError('forbidden');
  const [settings] = await tx
    .select({ window: posSettings.serviceCorrectionWindowHours })
    .from(posSettings)
    .where(eq(posSettings.orgId, org));
  const hours = settings?.window ?? DEFAULT_WINDOW_HOURS;
  for (const date of [original.startTime, replacement?.startTime, saleDate, now])
    if (date && (await isTicketPeriodLocked(tx, org, date)))
      throw new BookingCorrectionError('period_locked');
  const records = [original, ...(replacement ? [replacement] : [])];
  const locks = [];
  for (const booking of records) {
    const lock = await recordLockFor(
      tx,
      org,
      { type: 'sched_booking', id: booking.id, postedAt: booking.startTime },
      { now },
    );
    // TODO(handoff): keep booking-specific owner unlock fail-closed until the
    // approved record-ID route exists. See specs/149-booking-service-correction/plan.md.
    if (lock.locked) throw new BookingCorrectionError('record_locked');
    locks.push({ id: booking.id, lock });
  }
  const within =
    original.status !== 'completed' || correctionWindow(original.startTime, now, hours);
  if (
    (!within || locks.some(({ lock }) => lock.rules.length)) &&
    !caps.capabilities.can('stock', 'manage')
  )
    throw new BookingCorrectionError('needs_manager');
  return { hours, within, locks };
}

async function planInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  caps: FreshCapabilitySnapshot,
  bookingId: string,
  selection: BookingCorrectionTarget,
  opts: { now: Date; lock: boolean },
) {
  const org = ctx.tenantId;
  const ids =
    selection.mode === 'adopt' ? [bookingId, selection.replacementBookingId] : [bookingId];
  const lockedTickets = new Set<string>();
  if (opts.lock) {
    // Void takes the ticket row lock first. Lock candidate tickets in the
    // same order, then bookings and the exact line. Re-read all links after.
    await lockPosSettingsShared(tx, org);
    await lockPosIdentityShared(tx, org);
    for (const { ticket } of await saleCandidates(tx, org, ids, selection.ticketLineId))
      lockedTickets.add(ticket.id);
    if (lockedTickets.size)
      await tx
        .select({ id: posTickets.id })
        .from(posTickets)
        .where(and(eq(posTickets.orgId, org), inArray(posTickets.id, [...lockedTickets])))
        .orderBy(posTickets.id)
        .for('update');
  }
  const bookings = await readBookings(tx, org, ids, opts.lock);
  const original = bookings.get(bookingId);
  if (!original) throw new BookingCorrectionError('not_found');
  if (original.status === RETIRED_SERVICE_STATUS)
    throw new BookingCorrectionError('already_corrected');
  if (original.status !== 'completed' && !isLiveBookingStatus(original.status))
    throw new BookingCorrectionError('manual_review');
  let replacement: SchedBooking | null = null;
  if (selection.mode === 'adopt') {
    const candidate = bookings.get(selection.replacementBookingId);
    if (
      !candidate ||
      candidate.id === original.id ||
      original.status !== 'completed' ||
      !['accepted', 'completed'].includes(candidate.status) ||
      !groupId(original) ||
      groupId(original) !== groupId(candidate) ||
      original.resourceId !== candidate.resourceId ||
      !(original.partyId || original.crmContactId) ||
      !(await sameClientInTx(tx, org, original, candidate))
    )
      throw new BookingCorrectionError('replacement_not_eligible');
    // Retiring an anchor with unrelated products would hide those products
    // or silently move their ownership. Keep those visits out of this operation.
    const [products] = await tx
      .select({ id: schedBookingProducts.id })
      .from(schedBookingProducts)
      .where(
        and(eq(schedBookingProducts.orgId, org), eq(schedBookingProducts.bookingId, original.id)),
      )
      .limit(1);
    if (products)
      throw new BookingCorrectionError('manual_review', { cause: 'visit_has_anchor_products' });
    replacement = candidate;
  }
  if (
    [original, replacement].some(
      (booking) =>
        booking &&
        (booking.invoiceId ||
          booking.packageGrantId ||
          booking.paymentPlanId ||
          issuedAtSaleOf(booking.metadata) ||
          issuedTwiceOf(booking.metadata)),
    )
  )
    throw new BookingCorrectionError('manual_review', { cause: 'unsupported_booking_ownership' });
  const target = await serviceTarget(tx, org, selection, replacement, opts.lock);
  if (
    !replacement &&
    target.eventTypeId === original.eventTypeId &&
    target.productId === original.productId
  )
    throw new BookingCorrectionError('same_service');
  // Exact line row, after the booking lock. A claimant that won in between
  // exposes a different plan; never run effects while it owns the line.
  if (opts.lock && lockedTickets.size) {
    await tx
      .select({ id: posTicketLines.id })
      .from(posTicketLines)
      .where(
        and(
          eq(posTicketLines.orgId, org),
          inArray(posTicketLines.ticketId, [...lockedTickets]),
          sql`(${inArray(posTicketLines.bookingId, ids)}
        ${selection.ticketLineId ? sql`or ${posTicketLines.id} = ${selection.ticketLineId}` : sql``})`,
        ),
      )
      .orderBy(posTicketLines.id)
      .for('update');
  }
  const sale = await planSale(tx, ctx, original, replacement, target, selection);
  if (opts.lock && sale && !lockedTickets.has(sale.ticket.id))
    throw new BookingCorrectionError('stale_preview');
  const permission = await eligibility(
    tx,
    ctx,
    caps,
    original,
    replacement,
    sale?.ticket.submittedAt,
    opts.now,
  );
  const stock = await planBookingCorrectionStockInTx(tx, ctx, {
    original,
    replacement,
    mode: selection.mode,
    target,
    now: opts.now,
    recipeAnswers: selection.choices,
  });
  if (
    stock.action.reverse &&
    stock.first.issue &&
    (await isTicketPeriodLocked(tx, org, stock.first.issue.postedAt))
  )
    throw new BookingCorrectionError('period_locked');
  const surviving = replacement ?? original;
  const stockLines = [
    ...(stock.action.reverse
      ? (stock.first.issue?.quantities ?? []).map((row) => ({ ...row, action: 'reverse' as const }))
      : []),
    ...(stock.action.issue
      ? stock.recipe.map((row) => ({ ...row, action: 'issue' as const }))
      : []),
    ...(stock.action.retain
      ? stock.recipe.map((row) => ({ ...row, action: 'retain' as const }))
      : []),
    ...(stock.action.reserve
      ? stock.recipe.map((row) => ({ ...row, action: 'reserve' as const }))
      : []),
  ];
  const stockItemNames = new Map(
    stockLines.length
      ? (
          await tx
            .select({ id: stkItems.id, name: stkItems.name })
            .from(stkItems)
            .where(
              and(
                eq(stkItems.orgId, org),
                inArray(stkItems.id, [...new Set(stockLines.map((row) => row.itemId))]),
              ),
            )
        ).map((row) => [row.id, row.name])
      : [],
  );
  const view = {
    mode: selection.mode,
    originalBookingId: original.id,
    survivingBookingId: surviving.id,
    previousTitle: original.title,
    nextTitle: replacement ? (replacement.title ?? target.title) : target.title,
    saleLine: sale?.view ?? null,
    reversedEntryId: stock.action.reverse,
    issuedEntryId: null,
    retainedEntryId: stock.action.retain,
    stockLines: stockLines.map(({ itemId, qty, action }) => ({
      itemId,
      itemName: stockItemNames.get(itemId) ?? itemId,
      qty,
      action,
    })),
  } satisfies z.input<typeof receiptEvidence>;
  const snapshot = {
    bookings: [original, ...(replacement ? [replacement] : [])].map((b) => ({
      id: b.id,
      status: b.status,
      eventTypeId: b.eventTypeId,
      productId: b.productId,
      title: b.title,
      version: b.updatedAt.toISOString(),
    })),
    ticket: sale
      ? {
          lineId: sale.line.id,
          lineDescription: sale.line.description,
          lineMoney: sale.view.money,
          currency: sale.ticket.currency,
          bookingId: sale.line.bookingId,
          productId: sale.line.finProductId,
          submittedAt: sale.ticket.submittedAt.toISOString(),
          providerRef: sale.ticket.invoiceProviderRef,
          total: sale.ticket.total,
          discount: sale.ticket.discount,
          subtotal: sale.ticket.subtotal,
        }
      : null,
    permission: {
      hours: permission.hours,
      within: permission.within,
      locks: permission.locks.map(({ id, lock }) => ({
        id,
        rules: lock.rules,
        unlock: lock.unlock,
      })),
    },
    stock: stock.snapshot,
    target,
  };
  return {
    original,
    replacement,
    surviving,
    target,
    stock,
    sale,
    view,
    permission,
    snapshot,
    previewHash: hash({ org, actor: ctx.profileId, selection, view, snapshot }),
  };
}

function mapStock(error: unknown): never {
  if (error instanceof StockRecipeChoiceRequired)
    throw new BookingCorrectionError('choice_required', {}, error.prompts);
  if (error instanceof StockError) {
    if (error.code === 'choice_required' || error.code === 'negative_stock')
      throw new BookingCorrectionError(error.code, error.details);
    throw new BookingCorrectionError('manual_review', { cause: error.code });
  }
  throw error;
}

export async function previewBookingServiceCorrection(
  ctx: CoreCtx,
  bookingId: string,
  raw: unknown,
) {
  const profile = requireProfile(ctx);
  const selection = correctionTarget.parse(raw);
  return readOnly(ctx, async (tx) => {
    const caps = await active(
      resolveFreshCapabilitiesReadOnlyInTransaction(tx, ctx.tenantId, profile),
    );
    assertEdit(caps);
    try {
      const plan = await planInTx(tx, ctx, caps, z.uuid().parse(bookingId), selection, {
        now: new Date(),
        lock: false,
      });
      return {
        ...plan.view,
        previewHash: plan.previewHash,
        window: { hours: plan.permission.hours, within: plan.permission.within },
        stock: {
          ...plan.stock.action,
          recipe: plan.stock.recipe.map(({ itemId, warehouseId, qty }) => ({
            itemId,
            warehouseId,
            qty,
          })),
        },
      };
    } catch (error) {
      return mapStock(error);
    }
  });
}

function receipt(row: StkCorrection) {
  return {
    ...receiptEvidence.parse(row.after),
    correctionId: row.id,
    operationKey: row.operationKey,
    appliedAt: row.appliedAt.toISOString(),
    reason: row.reason,
    actorId: row.actorId,
  };
}

export async function applyBookingServiceCorrection(
  ctx: CoreCtx,
  bookingIdRaw: string,
  input: { selection: unknown; operationKey: string; previewHash: string; reason: string },
  actor: Actor,
) {
  const profile = requireProfile(ctx);
  if (actor.id !== profile) throw new BookingCorrectionError('forbidden');
  const bookingId = z.uuid().parse(bookingIdRaw);
  const selection = correctionTarget.parse(input.selection);
  const operationKey = z.uuid().parse(input.operationKey);
  const previewHash = z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .parse(input.previewHash);
  const reason = parseReason(input.reason);
  const org = ctx.tenantId;
  const payloadHash = hash({ org, actor: profile, bookingId, selection, previewHash, reason });
  await readOnly(ctx, async (tx) =>
    assertEdit(await active(resolveFreshCapabilitiesReadOnlyInTransaction(tx, org, profile))),
  );
  try {
    return await withOrgCore(ctx, async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout = '4s'`);
      const guard = await lockStockWrite(tx, ctx);
      const caps = await active(
        resolveFreshOperatorCapabilitiesForWriteInTransaction(tx, org, profile),
      );
      assertEdit(caps);
      const [prior] = await tx
        .select()
        .from(stkCorrections)
        .where(and(eq(stkCorrections.orgId, org), eq(stkCorrections.operationKey, operationKey)));
      if (prior) {
        if (prior.payloadHash !== payloadHash || prior.kind !== KIND || prior.actorId !== profile)
          throw new BookingCorrectionError('key_reuse');
        return { replayed: true, receipt: receipt(prior) };
      }
      const now = new Date();
      const correctionExists = async () => {
        const [known] = await tx
          .select({ id: stkCorrections.id })
          .from(stkCorrections)
          .where(
            and(
              eq(stkCorrections.orgId, org),
              eq(stkCorrections.kind, KIND),
              eq(stkCorrections.sourceType, SOURCE),
              eq(stkCorrections.sourceId, bookingId),
            ),
          )
          .limit(1);
        return Boolean(known);
      };
      const plan = await planInTx(tx, ctx, caps, bookingId, selection, { now, lock: true }).catch(
        async (error: unknown) => {
          if (
            error instanceof BookingCorrectionError &&
            error.code === 'same_service' &&
            (await correctionExists())
          )
            throw new BookingCorrectionError('already_corrected');
          throw error;
        },
      );
      if (plan.previewHash !== previewHash)
        throw new BookingCorrectionError(
          (await correctionExists()) ? 'already_corrected' : 'stale_preview',
        );
      const correctionId = randomUUID();
      if (plan.replacement) {
        if (plan.replacement.status !== 'completed')
          await setBookingStatusInTx(tx, ctx, plan.replacement.id, 'completed', { actor, reason });
        await tx
          .update(schedBookings)
          .set({ status: RETIRED_SERVICE_STATUS, updatedAt: now })
          .where(and(eq(schedBookings.orgId, org), eq(schedBookings.id, bookingId)));
        await tx.insert(schedBookingStatusLog).values({
          orgId: org,
          bookingId,
          fromStatus: plan.original.status,
          toStatus: RETIRED_SERVICE_STATUS,
          reason,
          changedBy: profile,
        });
      } else {
        await tx
          .update(schedBookings)
          .set({
            eventTypeId: plan.target.eventTypeId,
            productId: plan.target.productId,
            title: plan.target.title,
            updatedAt: now,
          })
          .where(and(eq(schedBookings.orgId, org), eq(schedBookings.id, bookingId)));
      }
      if (plan.sale && plan.sale.view.action !== 'keep') {
        const { sale, surviving } = plan;
        await tx
          .update(posTicketLines)
          .set({
            bookingId: surviving.id,
            ...(sale.alreadyTarget
              ? {}
              : { finProductId: plan.target.productId, description: plan.target.catalogName }),
          })
          .where(and(eq(posTicketLines.orgId, org), eq(posTicketLines.id, sale.line.id)));
      }
      const { entryId: issuedEntryId, archivedAccruals } = await applyBookingCorrectionStockInTx(
        tx,
        ctx,
        guard,
        plan.stock,
        actor,
      );
      const [row] = await tx
        .insert(stkCorrections)
        .values({
          id: correctionId,
          orgId: org,
          operationKey,
          kind: KIND,
          sourceType: SOURCE,
          sourceId: bookingId,
          sourceEntryId: plan.view.reversedEntryId,
          replacementEntryId: issuedEntryId,
          payloadHash,
          previewHash,
          reason,
          actorId: profile,
          before: {
            bookings: plan.snapshot.bookings,
            ticket: plan.snapshot.ticket,
            archivedAccruals,
          },
          intended: { selection },
          after: { ...plan.view, issuedEntryId },
          appliedAt: now,
        })
        .returning();
      if (!row) throw new BookingCorrectionError('manual_review');
      for (const { id, lock } of plan.permission.locks)
        if (lock.unlock)
          await consumeUnlockInTx(
            tx,
            org,
            {
              recordType: SOURCE,
              eventId: lock.unlock.eventId,
              recordId: id,
              correctionId,
              rules: lock.rules,
            },
            personActor(ctx, actor.name),
          );
      await recordAuditInTx(tx, ctx, {
        refType: SOURCE,
        refId: bookingId,
        op: 'workflow',
        actor,
        changes: [
          {
            field: 'bookingServiceCorrection',
            label: 'Corrección de servicio',
            old: plan.original.productId,
            new: {
              correctionId,
              survivingBookingId: plan.surviving.id,
              productId: plan.target.productId,
            },
          },
        ],
      });
      return { replayed: false, receipt: receipt(row) };
    });
  } catch (error) {
    return mapStock(error);
  }
}

export async function readBookingServiceCorrectionReceipt(
  ctx: CoreCtx,
  bookingId: string,
  receiptId: string,
) {
  return withOrgCore(ctx, async (tx) => {
    const [row] = await tx
      .select()
      .from(stkCorrections)
      .where(
        and(
          eq(stkCorrections.orgId, ctx.tenantId),
          eq(stkCorrections.id, receiptId),
          eq(stkCorrections.kind, KIND),
          eq(stkCorrections.sourceType, SOURCE),
          sql`(${stkCorrections.sourceId} = ${bookingId}::uuid or ${stkCorrections.after}->>'survivingBookingId' = ${bookingId})`,
        ),
      );
    return row ? receipt(row) : null;
  });
}

/** A charge candidate is an ownership/topology signal, never a name comparison. */
export async function getBookingServiceCorrectionHint(ctx: CoreCtx, booking: SchedBooking) {
  if (booking.status !== 'completed' || !(booking.partyId || booking.crmContactId)) return null;
  return withOrgCore(ctx, async (tx) => {
    const org = ctx.tenantId;
    if ((await saleCandidates(tx, org, [booking.id])).length) return null;
    const possible = await tx
      .select({
        lineId: posTicketLines.id,
        productId: posTicketLines.finProductId,
        description: posTicketLines.description,
        ticket: posTickets,
      })
      .from(posTicketLines)
      .innerJoin(
        posTickets,
        and(eq(posTickets.id, posTicketLines.ticketId), eq(posTickets.orgId, org)),
      )
      .where(
        and(
          eq(posTicketLines.orgId, org),
          eq(posTickets.status, 'submitted'),
          eq(posTicketLines.kind, 'service'),
          isNull(posTicketLines.bookingId),
          isNull(posTicketLines.planId),
          isNull(posTicketLines.redemptionId),
          sql`abs(extract(epoch from (${posTickets.submittedAt} - ${booking.startTime.toISOString()}::timestamptz))) <= 86400`,
        ),
      );
    const matches = [];
    const zone = possible.length ? await stockCheckpointTimeZone(tx, org) : '';
    for (const row of possible) {
      if (
        !row.productId ||
        instantDateKey(booking.startTime, zone) !== instantDateKey(row.ticket.submittedAt, zone) ||
        !(await sameClientInTx(tx, org, booking, row.ticket))
      )
        continue;
      matches.push({
        bookingId: booking.id,
        lineId: row.lineId,
        productId: row.productId,
        description: row.description,
        ticketLabel: row.ticket.humanId,
        ticketId: row.ticket.id,
      });
      if (matches.length > 1) return null;
    }
    return matches[0] ?? null;
  });
}
