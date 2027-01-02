import {
  and,
  asc,
  desc,
  eq,
  gte,
  inArray,
  isNull,
  lte,
  ne,
  notInArray,
  or,
  sql,
} from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import {
  admitStockWorkInTx,
  closeVoidedSaleStockWorkInTx,
  refuseStockBusy,
  settleStockWorkInTx,
} from './stock-work-intents.service';
import { withOrgCore, type CoreTx } from '$server/db/with-org-core';
import { versionedRead } from './org-data-version';
import type { CoreCtx } from '$server/auth/core-ctx';
import { memoRequest } from '$server/db/request-memo';
import {
  posShifts,
  posTickets,
  posTicketLines,
  posPayments,
  posEmissions,
  posClientLedger,
  posPackageGrants,
  posPackageRedemptions,
  posPaymentPlans,
  posPeriodLocks,
  type PosShift,
  type PosPeriodLock,
  type PosTicket,
  type PosTicketLine,
  type PosPayment,
  type PosEmission,
} from '$server/db/pg-pos-schema';
import { nextSerialId } from './naming-series';
import { isModuleEnabled } from './modules.service';
import { syncEventTypeForSellable } from './scheduling-catalog-sync';
import {
  resolveDefaultWarehouse,
  defaultWarehouseInTx,
  releaseAccruals,
  restoreAfterSaleVoid,
} from './stock-accruals.service';
import {
  checkpointsForBins,
  checkpointsForEntry,
  stockCheckpointsEnabled,
} from './stock-checkpoints';
import {
  createSourcedIssue,
  createSourcedIssueInTx,
  findEntryBySourceInTx,
  getEntry,
  getEntryInTx,
  submitEntry,
  submitEntryInTx,
  cancelEntryInTx,
  createEntryInTx,
  lockBinsInTx,
  lockStockWrite,
  assertStockWriteGuard,
  type StockWriteGuard,
  StockError,
  createItemInTx,
  getItemUomInfoInTx,
  setConsumptionInTx,
  deleteConsumptionInTx,
  listConsumptionInTx,
  listAllComponentEdges,
  listAllComponentEdgesInTx,
  type CreateIssueFromInvoiceLine,
} from './stock.service';
import {
  binKey,
  consumptionToStockQty,
  edgesByParent,
  explodeIssueRoots,
  round4,
  type ComponentEdge,
  type ExplodedIssueQuantities,
  type IssueRoot,
  type LineModifier,
} from './stock.logic';
import { transformFrozenIssueLines, type FrozenLine } from './stock-corrections.logic';
import {
  stkItems,
  stkConsumption,
  stkBins,
  stkEntries,
  stkLedger,
} from '$server/db/pg-schema/stock';
import { schedBookings, schedBookingProducts } from '$server/db/pg-scheduling-schema';
import { parties } from '$server/db/pg-party-schema';
import {
  finInvoices,
  finProducts,
  finProductComponents,
  finSettings,
} from '$server/db/pg-finance-schema';
import { instantDateKey, startOfZonedDate } from '$lib/time/zoned';
import { blockedPackageConsumption } from '$lib/components/pos/composition';
import { profiles } from '@minion-stack/db/pg';
import { upsertProductInTx } from './finance-products.service';
import { bustProductCategories, ensureProductCategoryInTx } from './pos-categories.service';
import { bustFinanceCache, getFinSettings } from './finance.service';
// Packages, plans and client credit use focused leaves; the public service
// barrels remain compatibility facades rather than runtime dependency roots.
import {
  addLedgerEntryInTx,
  reopenPlansIfUnpaidInTx,
  settlePlanIfPaid,
  type ClientRef,
} from './pos-accounts.service';
import { paidLinesInTx } from './pos/accounts/plan-detail';
import { createGrantsForTicketLine, reverseRedemptionInTx } from './pos-packages.service';
import { expiryFrom, grantToday, toAmount, type PackageEdge } from './pos-accounts.logic';
import {
  assertCanMarkNeverArrived,
  markNeverArrivedInTx,
  moneyReturnedInTx,
  neverArrivedMark,
  outsideMoneyMinor,
  paymentArrived,
} from './pos/never-arrived';
import { emitHubEvent } from '$server/events/emit';
// Emission runtime imports only focused POS leaves, so this dependency does
// not point back through the public service barrel.
import {
  triggerShadowEmission,
  listEmissionsForTicket,
  emissionStatusByTicket,
} from './pos-emission.service';
import {
  REQUIREMENT_KINDS as REQ_KINDS,
  REQUIREMENT_ERROR_CODE as REQ_CODE,
  missingRequirements as reqMissing,
} from '$lib/pos/requirements';
// The ONE code-format rail, shared with the client wizard. Pure module, no
// runtime deps — see the drift note in $lib/catalog/code.ts for why it is not
// duplicated here the way the old slugifyCode/slugify pair was.
import { codeError, normalizeCode, suggestCode } from '$lib/catalog/code';
import {
  classify,
  inferCategory,
  LINE_LABELS,
  ZONE_LABELS,
  type Taxonomy,
} from '$lib/catalog/taxonomy';

import { PosError } from './pos/errors';
import { plannedProductRowsInTx } from './scheduling-visit-products';
import {
  assertLineBookingsInTx,
  clearSaleMarksInTx,
  type SalePartItem,
  markedLineIdsInTx,
} from './pos/sale-appointments';
import {
  assertMissedVisitVoidInTx,
  assertVoidAllowedInTx,
  checkedVoidReason,
  voidScopeInTx,
} from './pos/sale-void';
import type { VoidPurpose } from '$lib/pos/void-window';
import { saleShortageMessage } from './pos/sale-shortage';
import { validateTicketMoney } from './pos/ticket-money';
export { computeTicketTotals } from './pos/ticket-money';
import { lockGrantSources, lockPosIdentityShared } from './pos/lock-key';
import { decimalToNumber, minorToDecimal } from '$lib/money/decimal';
import {
  withMoneyError,
  moneyMinor,
  moneyNumber,
  requirePosCurrency,
  storedDecimalNumber,
  storedMinorNumber,
  storedMoneyMinor,
} from './pos/money';
export { PosError } from './pos/errors';
import { checkedTicket, checkedTicketLine, checkedPayment, checkedLedger } from './pos/read-money';
import {
  lockCanonicalWallet,
  resolvePersistedWalletLockOwner,
  resolveWalletIdentity,
  walletOwnedPredicate,
  type CanonicalWalletIdentity,
} from './pos/wallet-identity';
import { checkedShift, computeExpected, moneyRecord } from './pos/shift-money';
export { computeExpected } from './pos/shift-money';
import {
  coverShortLinesInTx,
  plainQty,
  stockShortfallsInTx,
  type StockShortfallLine,
} from './stock-shortage';
export type { StockShortfallLine } from './stock-shortage';
import type { Actor } from './pos/actor';
export type { Actor } from './pos/actor';
import {
  emissionAllowedByMethods,
  getPosSettings,
  getPosSettingsInTx,
  paidWithUndeclaredSql,
  type PosSettings,
} from './pos/settings';
export {
  DEFAULT_POS_SETTINGS,
  REQUIREMENT_ERROR_CODE,
  REQUIREMENT_KINDS,
  REQUIREMENT_LEVELS,
  emissionAllowedByMethods,
  getPosCurrencyInTx,
  getPosSettings,
  getPosSettingsInTx,
  missingRequirements,
  normalizeMethods,
  normalizeRequirements,
  paidWithUndeclaredSql,
  updatePosSettings,
  type EmissionSettings,
  type PaymentMethod,
  type PosRequirements,
  type PosSettings,
  type PosSettingsPatch,
  type PosSettingsRead,
  type RequirementKind,
  type RequirementLevel,
} from './pos/settings';
import { isUniqueViolation } from './pos/db-errors';
import { planOperationId } from './pos/plan-operation';
export { isUniqueViolation } from './pos/db-errors';
import { creditPaymentIds, creditSpentInTx } from './pos/credit-payments';
import { assertTicketMutable, effectiveMethod, planTenderChange } from './pos/tender-correction';
import { recordAuditInTx } from './activity.service';
import { isTicketPeriodLocked, normalizePeriod, periodLockExists } from './pos/period-locks';
import { applyCheckoutBookingServiceChangesInTx } from './pos/booking-service-change';

const round2 = moneyNumber;

// ---- shifts ----

export interface ShiftSummary {
  ticketCount: number;
  voidCount: number;
  gross: number;
  byMethod: Record<string, number>;
  /** Live tickets SUNAT has not seen yet — what closing this shift will emit
   *  (spec 2026-10-15 T2). Always 0 while emission is off. */
  unemitted: number;
}

/** Per-method payment sums for one shift. EVERY row that arrived counts, whatever
 *  its ticket's status: a void states where the money went with its own refund
 *  row (`voidTicket`, spec 2026-10-13 I4), so a cash refund nets to zero in
 *  the same shift and shows as `-X` in a later one. A payment marked "never
 *  arrived" (`paymentArrived`) counts nowhere. */
async function paymentsByMethod(
  tx: CoreTx,
  orgId: string,
  shiftId: string,
): Promise<Record<string, number>> {
  const rows = await tx
    .select({ method: posPayments.method, amount: posPayments.amount })
    .from(posPayments)
    .where(and(eq(posPayments.orgId, orgId), eq(posPayments.shiftId, shiftId), paymentArrived));
  const totals = new Map<string, bigint>();
  for (const row of rows)
    totals.set(row.method, (totals.get(row.method) ?? 0n) + storedMoneyMinor(row.amount));
  return Object.fromEntries(
    [...totals].map(([method, total]) => [method, storedMinorNumber(total)]),
  );
}

export interface PaymentRow {
  ticketId: string;
  shiftId: string;
  method: string;
  amount: number;
  /** A void's counter-row (`voidTicket`, spec 2026-10-13 I4): it moves money in
   *  the shift that ISSUED the refund, which is not necessarily the ticket's
   *  own shift, and it is never "how this ticket was paid". */
  refund: boolean;
  /** Marked as never received: it counts in no total. `after_close` = its till's
   *  saved closing totals still include it, so the page shows the correction. */
  neverArrived: 'before_close' | 'after_close' | null;
  /** When the row posted — the history page's calendar views bucket by this. */
  at: Date;
}

/** Every payment row touching a set of tickets or a set of shifts, in ONE
 *  query — the history table needs both the per-ticket methods and the
 *  per-shift income. A payment that never arrived is returned with its mark, for
 *  the reader to show and never to add up (`payments-fold.ts`). */
export function listPaymentsFor(
  ctx: CoreCtx,
  opts: { ticketIds?: string[]; shiftIds?: string[] },
): Promise<PaymentRow[]> {
  const ticketIds = opts.ticketIds ?? [];
  const shiftIds = opts.shiftIds ?? [];
  if (!ticketIds.length && !shiftIds.length) return Promise.resolve([]);
  const scope = [
    ticketIds.length ? inArray(posPayments.ticketId, ticketIds) : undefined,
    shiftIds.length ? inArray(posPayments.shiftId, shiftIds) : undefined,
  ].filter((cond) => cond !== undefined);
  return withOrgCore(ctx, async (tx) => {
    const rows = await tx
      .select({
        ticketId: posPayments.ticketId,
        shiftId: posPayments.shiftId,
        method: posPayments.method,
        amount: posPayments.amount,
        metadata: posPayments.metadata,
        at: posPayments.paidAt,
      })
      .from(posPayments)
      .where(and(eq(posPayments.orgId, ctx.tenantId), or(...scope)))
      .orderBy(asc(posPayments.paidAt));
    return rows.map((row) => {
      const mark = neverArrivedMark(row);
      return {
        ticketId: row.ticketId,
        shiftId: row.shiftId,
        method: row.method,
        amount: storedMinorNumber(storedMoneyMinor(row.amount)),
        refund: (row.metadata as { kind?: string } | null)?.kind === 'refund',
        neverArrived: mark ? (mark.afterClose ? 'after_close' : 'before_close') : null,
        at: row.at,
      };
    });
  });
}

/** Display names for a set of profile ids (same fallback chain as `getTicket`'s
 *  cashier: displayName, then email). Unknown ids are simply absent. */
export async function profileNames(
  ctx: CoreCtx,
  ids: (string | null)[],
): Promise<Record<string, string>> {
  const unique = [...new Set(ids.filter((id): id is string => !!id))];
  if (!unique.length) return {};
  const rows = await ctx.db
    .select({ id: profiles.id, displayName: profiles.displayName, email: profiles.email })
    .from(profiles)
    .where(inArray(profiles.id, unique))
    .catch(() => []);
  return Object.fromEntries(rows.map((r) => [r.id, r.displayName || r.email || r.id]));
}

export interface ShiftPaymentRow {
  id: string;
  ticketId: string;
  humanId: string | null;
  customerName: string | null;
  method: string;
  amount: number;
  paidAt: Date;
}

/** Every payment row in one shift (refund rows included, negative), newest
 *  first — the rows behind the shift banner's per-method income menu. Same
 *  rule as `paymentsByMethod`, so the per-method sums there and the rows here
 *  can never disagree. Grouping is the caller's (pure, shift-income.ts). */
export function listShiftPayments(
  ctx: CoreCtx,
  shiftId: string,
  opts: { limit?: number } = {},
): Promise<ShiftPaymentRow[]> {
  return withOrgCore(ctx, async (tx) => {
    const rows = await tx
      .select({
        id: posPayments.id,
        ticketId: posPayments.ticketId,
        humanId: posTickets.humanId,
        customerName: posTickets.customerName,
        method: posPayments.method,
        amount: posPayments.amount,
        paidAt: posPayments.paidAt,
      })
      .from(posPayments)
      .innerJoin(posTickets, eq(posTickets.id, posPayments.ticketId))
      .where(
        and(eq(posPayments.orgId, ctx.tenantId), eq(posPayments.shiftId, shiftId), paymentArrived),
      )
      .orderBy(desc(posPayments.paidAt))
      .limit(opts.limit ?? 500);
    // Same checked projection as `checkedPayment` — a stored amount that has
    // no exact Number is a defect, not a rounded display value.
    return rows.map((row) => ({
      ...row,
      amount: storedMinorNumber(storedMoneyMinor(row.amount)),
    }));
  });
}

/** A shift is per USER since migration 20261011000000: every "the open shift"
 *  lookup is scoped to the acting profile. `null` matches the legacy rows that
 *  were opened before `opened_by` was always written. */
function openShiftOf(orgId: string, userId: string | null) {
  return and(
    eq(posShifts.orgId, orgId),
    eq(posShifts.status, 'open'),
    userId ? eq(posShifts.openedBy, userId) : isNull(posShifts.openedBy),
  );
}

/** Start of the org's current local day (fin settings timezone, Lima by default —
 *  the same rule as pos-auto-close.service). In-tx: withOrgCore must not nest. */
async function localMidnightInTx(tx: CoreTx, orgId: string, now: Date): Promise<Date | null> {
  const [row] = await tx
    .select({ tz: finSettings.timezone })
    .from(finSettings)
    .where(eq(finSettings.orgId, orgId))
    .limit(1);
  const tz = row?.tz ?? 'America/Lima';
  const midnight = startOfZonedDate(instantDateKey(now, tz), tz);
  return midnight.ok ? midnight.instant : null;
}

/**
 * Close one open shift row the caller holds FOR UPDATE — the single close path
 * for `closeShift` and for the first sale after local midnight (spec 148 S2).
 * Cash count only when the shift took cash: without a tendered-method payment
 * every method's count is its own total. An automatic close (`countedFromExpected`)
 * of a shift that DID take cash leaves `cash_count_due` for a manager to settle.
 * Returns undefined when the row was no longer open.
 */
async function closeShiftRowInTx(
  tx: CoreTx,
  orgId: string,
  open: PosShift,
  methods: readonly { id: string; takesTendered: boolean }[],
  input: {
    counted: Record<string, number>;
    countedFromExpected?: boolean;
    note: string | null;
    closedBy: string | null;
  },
): Promise<PosShift | undefined> {
  const byMethod = await paymentsByMethod(tx, orgId, open.id);
  const expected = computeExpected(byMethod, moneyRecord(open.openingFloat, 'stored'), methods);
  // `byMethod` carries a key for every method with a payment row, refunds included.
  const tookCash = methods.some((m) => m.takesTendered && Object.hasOwn(byMethod, m.id));
  const counted = { ...input.counted };
  // Nobody counts a card or a transfer: the register's own total is the count.
  for (const method of methods)
    if (input.countedFromExpected || !method.takesTendered || !tookCash)
      counted[method.id] = expected[method.id] ?? 0;
  const [closed] = await tx
    .update(posShifts)
    .set({
      status: 'closed',
      closedBy: input.closedBy,
      closedAt: new Date(),
      expected,
      counted,
      note: input.note,
      cashCountDue: Boolean(input.countedFromExpected) && tookCash,
      updatedAt: new Date(),
    })
    .where(and(eq(posShifts.id, open.id), eq(posShifts.orgId, orgId), eq(posShifts.status, 'open')))
    .returning();
  return closed;
}

/**
 * The actor's open shift, locked FOR SHARE (a close waits for the caller, or the
 * caller sees the shift closed). Spec 148 "Caja automática": in `auto` mode a
 * missing shift is opened right here, in the caller's transaction (the
 * one-open-per-user unique index makes concurrent first sales converge on one
 * row), and a shift opened before local midnight is closed first (counted =
 * expected; the hourly job sends its tickets) so the sale lands in today's shift.
 */
export async function lockedOpenShiftInTx(
  tx: CoreTx,
  orgId: string,
  actorId: string | null,
  settings: {
    shiftMode: 'manual' | 'auto';
    methods: readonly { id: string; takesTendered: boolean }[];
  },
): Promise<PosShift | undefined> {
  const locked = (strength: 'share' | 'update') =>
    tx.select().from(posShifts).where(openShiftOf(orgId, actorId)).limit(1).for(strength);
  // A NULL opener never conflicts on the per-user unique index, so it could open duplicates.
  if (settings.shiftMode !== 'auto' || !actorId) return (await locked('share'))[0];
  // Plain read first, then ONE lock of the right strength: never a share→update
  // upgrade, which could deadlock against the hourly close.
  const [seen] = await tx
    .select({ openedAt: posShifts.openedAt })
    .from(posShifts)
    .where(openShiftOf(orgId, actorId))
    .limit(1);
  const midnight = seen ? await localMidnightInTx(tx, orgId, new Date()) : null;
  if (seen && midnight && seen.openedAt < midnight) {
    const [stale] = await locked('update');
    // Another transaction may have rolled it over while we waited: only a row that
    // is STILL from before midnight gets closed; otherwise it is today's shift.
    if (stale && stale.openedAt < midnight)
      await closeShiftRowInTx(tx, orgId, stale, settings.methods, {
        counted: {},
        countedFromExpected: true,
        note: 'Cierre automático',
        closedBy: stale.openedBy,
      });
  }
  const [open] = await locked('share');
  if (open) return open;
  await tx
    .insert(posShifts)
    .values({ orgId, openedBy: actorId, openingFloat: {} })
    .onConflictDoNothing();
  return (await locked('share'))[0];
}

/** Every open shift in the org — the "other cashiers are open" indicator, and
 *  the close route's check of whose register it is about to count.
 *  GET-only memoisation (brief-debloat-c §3): a no-op passthrough outside a
 *  GET (see requestMemoHandle), so the open/close write paths are unaffected. */
export function listOpenShifts(
  ctx: CoreCtx,
): Promise<Array<{ id: string; openedBy: string | null; openedAt: Date }>> {
  return memoRequest(`open-shifts:${ctx.tenantId}`, () =>
    withOrgCore(ctx, (tx) =>
      tx
        .select({ id: posShifts.id, openedBy: posShifts.openedBy, openedAt: posShifts.openedAt })
        .from(posShifts)
        .where(and(eq(posShifts.orgId, ctx.tenantId), eq(posShifts.status, 'open')))
        .orderBy(asc(posShifts.openedAt)),
    ),
  );
}

/** GET-only memoisation (brief-debloat-c §3), keyed on tenant + caller
 *  (profile-scoped: each user's own open shift is a distinct answer) — a
 *  no-op passthrough outside a GET.
 *  TODO(handoff): no dedicated unit test for this function's memoisation
 *  (pos.service.ts has no pre-existing plain unit-test file; mocking
 *  shiftSummary's nested withOrgCore call plus this one was disproportionate
 *  to this change's time budget). listOpenShifts — the structurally simpler
 *  sibling added in the same change — has one in pos.service.memo.test.ts.
 *  Correctness here is backed by the live QA before/after measurement in the
 *  debloat-c PR instead; see also proposals/ for the open-items ledger. */
export async function getOpenShift(
  ctx: CoreCtx,
  userId: string | null,
): Promise<{ shift: PosShift; summary: ShiftSummary } | null> {
  return memoRequest(`open-shift:${ctx.tenantId}:${userId ?? 'none'}`, async () => {
    const [shift] = await withOrgCore(ctx, (tx) =>
      tx.select().from(posShifts).where(openShiftOf(ctx.tenantId, userId)).limit(1),
    );
    if (!shift) return null;
    const summary = await shiftSummary(ctx, shift.id);
    return { shift: checkedShift(shift), summary };
  });
}

export async function openShift(
  ctx: CoreCtx,
  input: { openingFloat: Record<string, number>; actor: Actor },
): Promise<PosShift> {
  requirePosCurrency((await getPosSettings(ctx)).currency);
  const openingFloat = moneyRecord(input.openingFloat, 'input');
  return withOrgCore(ctx, async (tx) => {
    const [existing] = await tx
      .select({ id: posShifts.id })
      .from(posShifts)
      .where(openShiftOf(ctx.tenantId, input.actor.id))
      .limit(1);
    if (existing) throw new PosError('you already have an open shift', 'shift_already_open');

    const [shift] = await tx
      .insert(posShifts)
      .values({ orgId: ctx.tenantId, openedBy: input.actor.id, openingFloat })
      .returning();
    return checkedShift(shift);
  });
}

export async function closeShift(
  ctx: CoreCtx,
  input: {
    counted: Record<string, number>;
    note?: string | null;
    actor: Actor;
    /** Close THIS shift instead of the actor's own one. The caller must have
     *  authorized it (`pos: manage`) — see /api/pos/shifts/close. */
    shiftId?: string;
    /** Spec 148 automatic close: nobody counted, so every method's count is
     *  the register's own total (tendered cash included). */
    countedFromExpected?: boolean;
  },
): Promise<PosShift & { emission: EmissionBatch | null }> {
  // withOrgCore doesn't nest (same reason as the accrual hook in
  // stock-accruals.service.ts) — fetch settings outside the tx block.
  const settings = await getPosSettings(ctx);
  requirePosCurrency(settings.currency);
  const counted = moneyRecord(input.counted, 'input');
  const closed = await withOrgCore(ctx, async (tx) => {
    // A stuck sale holding the shift fails this close instead of stalling the pooled connection.
    await tx.execute(sql`set local lock_timeout = '5s'`);
    // FOR UPDATE waits for every sale, void and correction holding the shift
    // FOR SHARE, so the totals below include what they committed.
    const [open] = await tx
      .select()
      .from(posShifts)
      .where(
        input.shiftId
          ? and(
              eq(posShifts.orgId, ctx.tenantId),
              eq(posShifts.id, input.shiftId),
              eq(posShifts.status, 'open'),
            )
          : openShiftOf(ctx.tenantId, input.actor.id),
      )
      .limit(1)
      .for('update');
    if (!open) throw new PosError('no open shift to close', 'no_open_shift');

    const closed = await closeShiftRowInTx(tx, ctx.tenantId, open, settings.methods, {
      counted,
      countedFromExpected: input.countedFromExpected,
      note: input.note ?? null,
      closedBy: input.actor.id,
    });
    if (!closed) throw new PosError('no open shift to close', 'no_open_shift');
    return checkedShift(closed);
  });
  // ---- POST-COMMIT: the close is the commit point to SUNAT (spec 2026-10-15
  // T2). Error tolerant by construction — `triggerShadowEmission` never
  // throws, a failed ticket degrades to an `error` row the history page
  // surfaces with "Reintentar". The count travels back to the close dialog.
  const emission =
    settings.emission.mode === 'shadow' ? await emitShiftTickets(ctx, closed.id) : null;
  return { ...closed, emission };
}

/** Spec 148 S2: closed shifts whose cash nobody counted (an automatic close of a
 *  shift that took cash), oldest first — the "¿Cuánto efectivo había?" prompt. */
export function listCashCountsDue(
  ctx: CoreCtx,
): Promise<Array<{ id: string; closedAt: Date | null; expected: unknown }>> {
  return withOrgCore(ctx, (tx) =>
    tx
      .select({ id: posShifts.id, closedAt: posShifts.closedAt, expected: posShifts.expected })
      .from(posShifts)
      .where(and(eq(posShifts.orgId, ctx.tenantId), eq(posShifts.cashCountDue, true)))
      .orderBy(asc(posShifts.closedAt)),
  );
}

/**
 * Record the real cash count of a shift an automatic close left owed (spec 148 S2).
 * Only drawer (tendered) methods are taken from the input; the difference against
 * `expected` stays visible in the shift history. Audited; settles the prompt.
 */
export async function recordShiftCashCount(
  ctx: CoreCtx,
  shiftId: string,
  input: { counted: Record<string, number>; actor: Actor },
): Promise<PosShift> {
  const settings = await getPosSettings(ctx);
  const tendered = settings.methods.filter((m) => m.takesTendered).map((m) => m.id);
  const typed = moneyRecord(input.counted, 'input');
  return withOrgCore(ctx, async (tx) => {
    const [shift] = await tx
      .select()
      .from(posShifts)
      .where(
        and(
          eq(posShifts.orgId, ctx.tenantId),
          eq(posShifts.id, shiftId),
          eq(posShifts.cashCountDue, true),
        ),
      )
      .limit(1)
      .for('update');
    if (!shift) throw new PosError('no cash count is owed for this shift', 'not_found');
    const before = moneyRecord(shift.counted ?? {}, 'stored', { signed: true });
    const counted = { ...before };
    for (const id of tendered) if (Object.hasOwn(typed, id)) counted[id] = typed[id];
    const [saved] = await tx
      .update(posShifts)
      .set({ counted, cashCountDue: false, updatedAt: new Date() })
      .where(and(eq(posShifts.id, shift.id), eq(posShifts.orgId, ctx.tenantId)))
      .returning();
    await recordAuditInTx(tx, ctx, {
      refType: 'pos_shift',
      refId: shift.id,
      op: 'update',
      changes: tendered
        .filter((id) => before[id] !== counted[id])
        .map((id) => ({
          field: `counted.${id}`,
          label: 'Conteo',
          old: before[id] ?? null,
          new: counted[id],
        })),
      actor: input.actor,
    });
    return checkedShift(saved);
  });
}

export interface EmissionBatch {
  /** Tickets handed to SUNAT (a pending row each). */
  queued: number;
  /** Live tickets left out because a tender is marked "no se declara". */
  skipped: number;
}

const MAX_AUTOMATIC_SEND_ERRORS = 3;

/** The shift's live tickets SUNAT has not seen: non-void, and no emission row
 *  other than `error` (I5 — close and retry are the same read). */
/** A ticket written by a data import (`metadata.import`, e.g. scripts/bp-import.ts) is
 *  history from another system: never declared to SUNAT, never posted to stock. */
function isImportedTicket(ticket: { metadata?: unknown }): boolean {
  return Boolean((ticket.metadata as { import?: unknown } | null | undefined)?.import);
}

async function listUnemittedTickets(
  ctx: CoreCtx,
  shiftId: string,
  opts: { automatic?: boolean } = {},
): Promise<PosTicket[]> {
  const rows = await withOrgCore(ctx, (tx) =>
    tx
      .select()
      .from(posTickets)
      .where(
        and(
          eq(posTickets.orgId, ctx.tenantId),
          eq(posTickets.shiftId, shiftId),
          ne(posTickets.status, 'void'),
          sql`not exists (select 1 from pos_emissions e where e.org_id = ${ctx.tenantId} and e.ticket_id = ${posTickets.id} and e.status <> 'error')`,
          // A locked month is archived: a retry never re-stamps it (T4).
          sql`not ${periodLockExists(ctx.tenantId, posTickets.submittedAt)}`,
          // The hourly resend (spec 148 S2) never retries a SUNAT validation
          // rejection (it fails the same way), and gives up after 3 errors (each try
          // burns a correlativo): a person ("Reintentar") takes it from there.
          opts.automatic
            ? sql`not exists (select 1 from pos_emissions e where e.org_id = ${ctx.tenantId} and e.ticket_id = ${posTickets.id} and e.status = 'error' and e.response_description like '%soap-env:Client%')`
            : undefined,
          opts.automatic
            ? sql`(select count(*) from pos_emissions e where e.org_id = ${ctx.tenantId} and e.ticket_id = ${posTickets.id} and e.status = 'error') < ${MAX_AUTOMATIC_SEND_ERRORS}`
            : undefined,
        ),
      )
      .orderBy(asc(posTickets.submittedAt)),
  );
  return rows.map(checkedTicket);
}

/**
 * Emit every not-yet-emitted live ticket of a shift (close, and the history
 * page's "Reintentar", which by I5 is the same operation). One pending row per
 * ticket; the beta calls queue behind the serialized gate in
 * pos-emission.service. Tickets paid with a non-SUNAT tender are skipped, the
 * same admission `submitTicket` used to apply per sale.
 */
export async function emitShiftTickets(
  ctx: CoreCtx,
  shiftId: string,
  opts: { automatic?: boolean } = {},
): Promise<EmissionBatch> {
  const settings = await getPosSettings(ctx);
  if (settings.emission.mode !== 'shadow') return { queued: 0, skipped: 0 };
  const tickets = await listUnemittedTickets(ctx, shiftId, opts);
  if (!tickets.length) return { queued: 0, skipped: 0 };
  const payments = await withOrgCore(ctx, (tx) =>
    tx
      .select({ ticketId: posPayments.ticketId, method: posPayments.method })
      .from(posPayments)
      .where(
        and(
          eq(posPayments.orgId, ctx.tenantId),
          inArray(
            posPayments.ticketId,
            tickets.map((t) => t.id),
          ),
        ),
      ),
  );
  let queued = 0;
  let skipped = 0;
  for (const ticket of tickets) {
    const own = payments.filter((p) => p.ticketId === ticket.id);
    // "Sin monto": a 0-total ticket has nothing to declare (spec 148 S2).
    if (
      isImportedTicket(ticket) ||
      !(Number(ticket.total) > 0) ||
      !emissionAllowedByMethods(settings.methods, own)
    ) {
      skipped++;
      continue;
    }
    await triggerShadowEmission(ctx, ticket, settings);
    queued++;
  }
  return { queued, skipped };
}

/** "Emitir ahora": one ticket, during the open shift, for a customer who
 *  needs the comprobante on the spot (spec T2). Refuses what the batch would
 *  silently skip, so the cashier learns why. */
export async function emitTicketNow(ctx: CoreCtx, ticketId: string): Promise<PosEmission[]> {
  const settings = await getPosSettings(ctx);
  if (settings.emission.mode !== 'shadow')
    throw new PosError('SUNAT emission is off for this organization', 'emission_off');
  const ticket = await loadTicketRow(ctx, ticketId);
  if (!ticket) throw new PosError('ticket not found', 'not_found');
  if (ticket.status === 'void') throw new PosError('ticket is void', 'ticket_void');
  if (isImportedTicket(ticket))
    throw new PosError('imported history is not declared to SUNAT', 'imported_ticket');
  if (await withOrgCore(ctx, (tx) => isTicketPeriodLocked(tx, ctx.tenantId, ticket.submittedAt)))
    throw new PosError('Periodo cerrado por contabilidad', 'period_locked');
  const status = (await emissionStatusByTicket(ctx, [ticketId]))[ticketId];
  if (status && status !== 'error')
    throw new PosError('ticket already has an emission', 'already_emitted');
  const payments = await withOrgCore(ctx, (tx) =>
    tx
      .select({ method: posPayments.method })
      .from(posPayments)
      .where(and(eq(posPayments.orgId, ctx.tenantId), eq(posPayments.ticketId, ticketId))),
  );
  if (!emissionAllowedByMethods(settings.methods, payments))
    throw new PosError('a tender on this ticket is not declared to SUNAT', 'method_not_sunat');
  if (!(Number(ticket.total) > 0))
    throw new PosError('nothing to declare: the ticket total is 0', 'nothing_to_declare');
  await triggerShadowEmission(ctx, ticket, settings);
  return listEmissionsForTicket(ctx, ticketId);
}

export async function listShifts(
  ctx: CoreCtx,
  opts: { limit?: number; from?: Date } = {},
): Promise<PosShift[]> {
  requirePosCurrency((await getPosSettings(ctx)).currency);
  const conds = [eq(posShifts.orgId, ctx.tenantId)];
  if (opts.from) conds.push(gte(posShifts.openedAt, opts.from));
  const shifts = await withOrgCore(ctx, (tx) =>
    tx
      .select()
      .from(posShifts)
      .where(and(...conds))
      .orderBy(sql`${posShifts.openedAt} desc`)
      .limit(opts.limit ?? 100),
  );
  return shifts.map(checkedShift);
}

export async function shiftSummary(ctx: CoreCtx, shiftId: string): Promise<ShiftSummary> {
  const settings = await getPosSettings(ctx);
  requirePosCurrency(settings.currency);
  return withOrgCore(ctx, async (tx) => {
    const byMethod = await paymentsByMethod(tx, ctx.tenantId, shiftId);
    const tickets = await tx
      .select({ status: posTickets.status, total: posTickets.total })
      .from(posTickets)
      .where(and(eq(posTickets.orgId, ctx.tenantId), eq(posTickets.shiftId, shiftId)));

    let grossMinor = 0n;
    let voidCount = 0;
    for (const t of tickets) {
      if (t.status === 'void') voidCount++;
      else grossMinor += storedMoneyMinor(t.total);
    }
    let unemitted = 0;
    if (settings.emission.mode === 'shadow') {
      const [row] = (await tx.execute(sql`
        select count(*)::int as n from pos_tickets t
        where t.org_id = ${ctx.tenantId} and t.shift_id = ${shiftId} and t.status <> 'void'
          and t.total > 0
          and not ${paidWithUndeclaredSql(ctx.tenantId, sql`t.id`, settings.methods)}
          and not exists (select 1 from pos_emissions e
            where e.org_id = t.org_id and e.ticket_id = t.id and e.status <> 'error')
      `)) as unknown as Array<{ n: number | string }>;
      unemitted = Number(row?.n ?? 0);
    }
    return {
      ticketCount: tickets.length,
      voidCount,
      gross: storedMinorNumber(grossMinor),
      byMethod,
      unemitted,
    };
  });
}

// ---- tickets ----

export interface TicketLineInput {
  kind: 'service' | 'product';
  finProductId?: string | null;
  bookingId?: string | null;
  bookingServiceChange?: { fromProductId: string };
  description: string;
  qty: number;
  unitPrice: number;
  discount?: number;
  /** Instalment line: this line pays down `pos_payment_plans.id` (spec §3.4).
   *  The ticket still balances exactly — a plan is N fully-paid tickets. */
  planId?: string | null;
  /** What the plan still owed when the line was added. A charge that finds
   *  another balance is refused: the same part may already be paid. */
  planRemaining?: number;
  /** This line is covered by a package session already drawn at booking time
   *  (`pos_package_redemptions.id`, spec §3.2). Such a line is priced at 0, as
   *  may any other line — a zero price is a valid value. */
  redemptionId?: string | null;
}

export interface TicketPaymentInput {
  method: string;
  amount: number;
  tendered?: number | null;
}

export interface SubmitTicketInput {
  lines: TicketLineInput[];
  payments: TicketPaymentInput[];
  partyId?: string | null;
  crmContactId?: string | null;
  customerName?: string | null;
  discount?: number;
  note?: string | null;
  actor: Actor;
  /** Manager/owner override (rbac 'pos'/'manage', enforced by the route):
   *  submit even when a tracked line lacks stock. A short item leaves with what
   *  is available (never below zero, see ALLOW_NEGATIVE_STOCK_V1); the missing
   *  rest is recorded in the returned stockWarning. */
  allowNegativeStock?: boolean;
  /** Revision returned by settings/preview. Required for every committing sale. */
  paymentPolicyRevision?: string;
  /** Client-chosen id (spec 116 FR-015): a repeat returns the first ticket. */
  ticketId?: string;
}

export interface StockWarning {
  code: string;
  message: string;
  draftEntryId?: string;
  /** The movement that did leave: a short sale has one unless nothing was available. */
  entryId?: string;
  /** Per-line detail when code is 'negative_stock' / 'insufficient_stock'. */
  items?: StockShortfallLine[];
}

/** Read-only sale preview avoids loading all of the open shift's tickets/payments. */
export async function previewTicket(
  ctx: CoreCtx,
  input: Pick<SubmitTicketInput, 'lines' | 'payments' | 'discount'>,
) {
  const settings = await getPosSettings(ctx);
  const {
    payments: _payments,
    creditPaid: _creditPaid,
    ...totals
  } = validateTicketMoney(input, settings);
  // Per-user shifts: the flag answers "can I ring this up?", so it is the
  // CALLER's shift — `ctx.profileId` is the acting profile on both the web
  // routes and the gateway (there it is the agent's owner).
  const [shift] = await withOrgCore(ctx, (tx) =>
    tx
      .select({ id: posShifts.id })
      .from(posShifts)
      .where(openShiftOf(ctx.tenantId, ctx.profileId ?? null))
      .limit(1),
  );
  return {
    ...totals,
    // Automatic mode (spec 148) opens the shift with the sale itself.
    openShift: Boolean(shift) || settings.shiftMode === 'auto',
    paymentPolicyRevision: settings.paymentPolicyRevision,
  };
}

function loadTicketRow(ctx: CoreCtx, id: string): Promise<PosTicket | null> {
  return withOrgCore(ctx, (tx) => loadTicketRowInTx(tx, ctx, id));
}

async function loadTicketRowInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  id: string,
  opts: { forUpdate?: boolean } = {},
): Promise<PosTicket | null> {
  const q = tx
    .select()
    .from(posTickets)
    .where(and(eq(posTickets.id, id), eq(posTickets.orgId, ctx.tenantId)))
    .limit(1);
  const [row] = opts.forUpdate ? await q.for('update') : await q;
  return row ? checkedTicket(row) : null;
}

async function stampTicketStock(
  ctx: CoreCtx,
  id: string,
  patch: { stockEntryId: string | null; stockWarning: StockWarning | null },
): Promise<void> {
  await withOrgCore(ctx, (tx) => stampTicketStockInTx(tx, ctx, id, patch));
}

async function stampTicketStockInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  id: string,
  patch: { stockEntryId: string | null; stockWarning: StockWarning | null },
): Promise<void> {
  await tx
    .update(posTickets)
    .set({ stockEntryId: patch.stockEntryId, stockWarning: patch.stockWarning })
    .where(and(eq(posTickets.id, id), eq(posTickets.orgId, ctx.tenantId)));
}

/**
 * Line→stock resolution. The line's KIND decides (meta spec 120):
 *   · a product line always issues at the sale, linked to a visit or not;
 *   · a service line issues nothing — its supplies are reserved when it is
 *     scheduled and issued once, when the appointment is completed. The two
 *     exceptions keep the sale as their only deduction: a package session
 *     redeemed at the counter (`redemptionId`, no booking) and a bundle line.
 * Unmapped lines issue nothing. Aggregated by item so two lines mapping to
 * the same item collapse into one issue line.
 *
 * ONE stock path (meta spec 024): a sellable reaches stock only through its
 * stk_consumption recipe (qty × qtyPerUnit per mapped item), whatever its
 * kind. The old 1:1 stk_items.fin_product_id bridge was retired by migration
 * 20261017120000, which turned every bridge-only product into a recipe row.
 */
export interface IssueResolution {
  consumptionByFinProductId: Map<string, { itemId: string; qtyPerUnit: number }[]>;
  byParent: Map<string, ComponentEdge[]>;
  isStockItem: (id: string) => boolean;
}

/** The recipe and the component graph for a set of sellables — two queries
 *  total, shared by ticket issuing and catalog availability. */
function loadIssueResolution(ctx: CoreCtx, finIds: string[]): Promise<IssueResolution> {
  return withOrgCore(ctx, (tx) => loadIssueResolutionTx(tx, ctx, finIds));
}

async function loadIssueResolutionTx(
  tx: CoreTx,
  ctx: CoreCtx,
  finIds: string[],
): Promise<IssueResolution> {
  const consumptionByFinProductId = new Map<string, { itemId: string; qtyPerUnit: number }[]>();
  if (finIds.length) {
    const consumptionRows = await tx
      .select({
        finProductId: stkConsumption.finProductId,
        itemId: stkConsumption.itemId,
        qtyPerUnit: stkConsumption.qtyPerUnit,
      })
      .from(stkConsumption)
      .where(
        and(eq(stkConsumption.orgId, ctx.tenantId), inArray(stkConsumption.finProductId, finIds)),
      );
    for (const r of consumptionRows) {
      const list = consumptionByFinProductId.get(r.finProductId) ?? [];
      list.push({ itemId: r.itemId, qtyPerUnit: Number(r.qtyPerUnit) });
      consumptionByFinProductId.set(r.finProductId, list);
    }
  }
  // The component graph, loaded once for every line.
  const { byParent, isStockItem } = await loadComponentGraphTx(tx, ctx);
  return { consumptionByFinProductId, byParent, isStockItem };
}

/** Same-transaction rule resolution: every recipe/component/bundle read uses the PASSED transaction. */
export async function loadIssueResolutionInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  guard: StockWriteGuard,
  finIds: readonly string[],
): Promise<IssueResolution> {
  assertStockWriteGuard(tx, ctx, guard);
  return loadIssueResolutionTx(tx, ctx, [...finIds]);
}

/** ONE line → stock-leaf quantities (see resolveIssueLines). */
function explodeLineForIssue(
  finProductId: string,
  qty: number,
  modifiers: LineModifier[],
  res: IssueResolution,
): ExplodedIssueQuantities {
  const roots: IssueRoot[] = (res.consumptionByFinProductId.get(finProductId) ?? []).map((mp) => ({
    itemId: mp.itemId,
    qty: qty * mp.qtyPerUnit,
    unitKind: 'consumption',
  }));
  return explodeIssueRoots(roots, qty, res.byParent, res.isStockItem, modifiers);
}

/** Bundle products among `productIds` — the only unlinked, unredeemed service
 *  lines that still issue at the sale. No query when there is nothing to ask. */
async function bundleProductIds(
  tx: CoreTx,
  ctx: CoreCtx,
  productIds: string[],
): Promise<Set<string>> {
  if (!productIds.length) return new Set();
  const rows = await tx
    .selectDistinct({ id: finProductComponents.bundleProductId })
    .from(finProductComponents)
    .where(
      and(
        eq(finProductComponents.orgId, ctx.tenantId),
        inArray(finProductComponents.bundleProductId, productIds),
      ),
    );
  return new Set(rows.map((r) => r.id));
}

/** What left stock with the sale for one line. `items` is empty when all of it did. */
interface SaleLineIssue {
  full: boolean;
  items: SalePartItem[];
  /** What did not leave, in both units. */
  missing: (SalePartItem & { requested: number; itemName: string })[];
}

/** An aggregated issue in both units, per item. */
async function issueQuantitiesInTx(tx: CoreTx, ctx: CoreCtx, issue: CreateIssueFromInvoiceLine[]) {
  const ids = [...new Set(issue.map((l) => l.itemId))];
  const items = ids.length
    ? await tx
        .select({
          id: stkItems.id,
          name: stkItems.name,
          unitsPerStockUom: stkItems.unitsPerStockUom,
        })
        .from(stkItems)
        .where(and(eq(stkItems.orgId, ctx.tenantId), inArray(stkItems.id, ids)))
    : [];
  return ids.map((itemId) => {
    const item = items.find((i) => i.id === itemId);
    const unitsPerStockUom = item?.unitsPerStockUom == null ? null : Number(item.unitsPerStockUom);
    const qty = issue
      .filter((l) => l.itemId === itemId)
      .reduce(
        (n, l) =>
          n +
          (l.qtyConsumption != null
            ? consumptionToStockQty({ unitsPerStockUom }, l.qtyConsumption)
            : l.qty),
        0,
      );
    return {
      itemId,
      itemName: item?.name ?? itemId,
      qty: round4(qty),
      perStockUnit: unitsPerStockUom || 1,
    };
  });
}

/** Kept on the sale's movement: services whose appointment issues them, so nothing of them is in it.
 *  One can lose that appointment later, and then looks like a line that issued at the sale. */
function leftToVisits(
  lines: readonly PosTicketLine[],
  marked: ReadonlyMap<string, unknown>,
): { leftToVisits?: string[] } {
  const ids = lines
    .filter((l) => l.kind === 'service' && l.bookingId && !marked.has(l.id))
    .map((l) => l.id);
  return ids.length ? { leftToVisits: ids } : {};
}

/**
 * What a short sale deducted, divided over its lines: goods handed over at the counter first,
 * then the services in line order. Every line that issues here is named, so one that issued
 * nothing at the sale is not taken for the one that did.
 */
async function deductedPerLineInTx<T extends StockShortfallLine & { deducted: number }>(
  tx: CoreTx,
  ctx: CoreCtx,
  lines: readonly PosTicketLine[],
  shortfalls: T[],
): Promise<T[]> {
  if (!shortfalls.length) return shortfalls;
  if (lines.length === 1)
    return shortfalls.map((s) => ({
      ...s,
      lines: { [lines[0]!.id]: { needed: s.requested, deducted: s.deducted } },
    }));
  const ordered = [...lines].sort(
    (a, b) =>
      Number(b.kind === 'product') - Number(a.kind === 'product') ||
      a.lineNo - b.lineNo ||
      a.id.localeCompare(b.id),
  );
  const needs: { id: string; need: Map<string, number> }[] = [];
  for (const line of ordered) {
    const own = await issueQuantitiesInTx(tx, ctx, await resolveIssueLinesTx(tx, ctx, [line]));
    needs.push({ id: line.id, need: new Map(own.map((q) => [q.itemId, q.qty])) });
  }
  return shortfalls.map((s) => {
    let left = s.deducted;
    const byLine: NonNullable<StockShortfallLine['lines']> = {};
    for (const { id, need } of needs) {
      const wanted = need.get(s.itemId);
      if (wanted === undefined) continue;
      const got = Math.min(left, wanted);
      byLine[id] = { needed: wanted, deducted: plainQty(got) };
      left = plainQty(left - got);
    }
    return { ...s, lines: byLine };
  });
}

/**
 * Did this sale line's recipe leave stock with the sale itself (spec 133 R6)?
 * A service line that is a package session or a bundle; null when nothing of it
 * left. Re-derived from the sale's live movement and what the sale recorded as
 * short, not from the line's shape, so a line that was linked at submit (nothing
 * issued then) and later lost its appointment to a cancel is not mistaken, even
 * when goods of the same sale took the same supply (`leftToVisits`).
 */
export async function lineIssuedAtSaleInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  ticket: { stockEntryId: string | null; stockWarning: unknown },
  line: PosTicketLine,
): Promise<SaleLineIssue | null> {
  if (line.kind !== 'service' || !line.finProductId || line.planId || !ticket.stockEntryId)
    return null;
  if (!line.redemptionId && !(await bundleProductIds(tx, ctx, [line.finProductId])).size)
    return null;
  const recipe = await issueQuantitiesInTx(
    tx,
    ctx,
    await resolveIssueLinesTx(tx, ctx, [{ ...line, id: '', bookingId: null }]),
  );
  if (!recipe.length) return null;
  const moved = await tx
    .select({ itemId: stkLedger.itemId, metadata: stkEntries.metadata })
    .from(stkLedger)
    .innerJoin(
      stkEntries,
      and(eq(stkEntries.id, stkLedger.entryId), eq(stkEntries.orgId, ctx.tenantId)),
    )
    .where(
      and(
        eq(stkLedger.orgId, ctx.tenantId),
        eq(stkLedger.entryId, ticket.stockEntryId),
        eq(stkEntries.status, 'submitted'),
      ),
    );
  const entry = moved[0]?.metadata as { leftToVisits?: string[] } | null | undefined;
  if (entry?.leftToVisits?.includes(line.id)) return null;
  const out = new Set(moved.map((m) => m.itemId));
  const short = (ticket.stockWarning as StockWarning | null)?.items ?? [];
  const parts = recipe.map(({ perStockUnit, qty: need, ...item }) => {
    const s = short.find((x) => x.itemId === item.itemId);
    const left = !s
      ? out.has(item.itemId)
        ? need
        : 0
      : // shortcut: a short sale from before `lines` has no split, so this line counts as
        // having got what left. It can never deduct twice; drop once those sales are scheduled.
        s.lines
        ? Math.min(need, s.lines[line.id]?.deducted ?? 0)
        : Math.min(need, s.deducted ?? 0);
    return { ...item, requested: need, left, missing: plainQty(need - left), perStockUnit };
  });
  if (parts.every((p) => p.missing <= 0)) return { full: true, items: [], missing: [] };
  if (parts.every((p) => p.left <= 0)) return null;
  const inBoth = (qty: number, perStockUnit: number) => ({
    qty,
    qtyConsumption: round4(qty * perStockUnit),
  });
  return {
    full: false,
    items: parts
      .filter((p) => p.left > 0)
      .map((p) => ({ itemId: p.itemId, ...inBoth(p.left, p.perStockUnit) })),
    missing: parts
      .filter((p) => p.missing > 0)
      .map((p) => ({
        itemId: p.itemId,
        itemName: p.itemName,
        requested: p.requested,
        ...inBoth(p.missing, p.perStockUnit),
      })),
  };
}

function resolveIssueLines(
  ctx: CoreCtx,
  lines: PosTicketLine[],
): Promise<CreateIssueFromInvoiceLine[]> {
  return withOrgCore(ctx, (tx) => resolveIssueLinesTx(tx, ctx, lines));
}

/** Same-transaction line→issue resolution (product/service/bundle/redemption/modifier semantics unchanged). */
export async function resolveIssueLinesInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  guard: StockWriteGuard,
  lines: readonly PosTicketLine[],
): Promise<CreateIssueFromInvoiceLine[]> {
  assertStockWriteGuard(tx, ctx, guard);
  return resolveIssueLinesTx(tx, ctx, [...lines]);
}

async function resolveIssueLinesTx(
  tx: CoreTx,
  ctx: CoreCtx,
  lines: PosTicketLine[],
): Promise<CreateIssueFromInvoiceLine[]> {
  // Service lines awaiting scheduling: only a bundle among them issues here.
  const awaiting = lines.filter(
    (l) => l.kind !== 'product' && l.finProductId && !l.bookingId && !l.redemptionId,
  );
  const bundles = await bundleProductIds(tx, ctx, [
    ...new Set(awaiting.map((l) => l.finProductId as string)),
  ]);
  // Spec 133: a line booked AFTER its sale, whose supplies left at the sale, is
  // named by its appointment's mark; it still counts as issued here, so a
  // re-derivation (spec 124 swap) matches the live movement.
  const marked = await markedLineIdsInTx(tx, ctx.tenantId, lines);
  const issuesAtSale = (l: PosTicketLine): boolean => {
    if (!l.finProductId) return false; // unmapped
    if (l.kind === 'product') return true;
    if (l.id && marked.has(l.id)) return true;
    if (l.bookingId) return false; // booking-owned: issued at completion
    return Boolean(l.redemptionId) || bundles.has(l.finProductId);
  };
  const finIds = [...new Set(lines.filter(issuesAtSale).map((l) => l.finProductId as string))];
  const res = await loadIssueResolutionTx(tx, ctx, finIds);

  // Resolve AND expand per line, not in two phases: modifiers (#9) are a
  // property of the LINE, so an aggregate-then-expand pass would have already
  // merged away the identity they attach to.
  const stockQtyByItem = new Map<string, number>();
  const consumptionQtyByItem = new Map<string, number>();
  const accumulate = (target: Map<string, number>, additions: Map<string, number>) => {
    for (const [itemId, qty] of additions) target.set(itemId, (target.get(itemId) ?? 0) + qty);
  };
  for (const l of lines) {
    if (!issuesAtSale(l) || !l.finProductId) continue;
    // A short sale owns only the part its appointment recorded; the visit issues the rest.
    const part = l.id ? marked.get(l.id) : null;
    if (part) {
      accumulate(consumptionQtyByItem, new Map(part.map((i) => [i.itemId, i.qtyConsumption])));
      continue;
    }
    const exploded = explodeLineForIssue(l.finProductId, Number(l.qty), lineModifiersOf(l), res);
    accumulate(stockQtyByItem, exploded.stockQtyByItem);
    accumulate(consumptionQtyByItem, exploded.consumptionQtyByItem);
  }
  return [
    ...[...stockQtyByItem]
      .filter(([, q]) => q > 0)
      .map(([itemId, qty]) => ({ itemId, qty: round4(qty) })),
    ...[...consumptionQtyByItem]
      .filter(([, q]) => q > 0)
      .map(([itemId, qtyConsumption]) => ({
        itemId,
        // Required compatibility field. The stock service ignores it whenever
        // qtyConsumption is present and converts authoritatively server-side.
        qty: round4(qtyConsumption),
        qtyConsumption: round4(qtyConsumption),
      })),
  ];
}

/**
 * How many units of ONE sellable the current bins cover: the bottleneck
 * ingredient decides — min over stock leaves of floor(on-hand ÷ needed per
 * unit), needs converted to each item's STOCK uom first (a recipe is written
 * in consumption uom, bins are kept in stock uom). Null when nothing is needed.
 */
export function recipeBottleneck(
  needs: { itemId: string; stockQty: number; consumptionQty: number }[],
  binQtyByItem: Map<string, number>,
  unitsPerStockUomByItem: Map<string, number | null>,
): number | null {
  let min: number | null = null;
  for (const n of needs) {
    const needed =
      n.stockQty +
      consumptionToStockQty(
        { unitsPerStockUom: unitsPerStockUomByItem.get(n.itemId) ?? null },
        n.consumptionQty,
      );
    if (!(needed > 0)) continue;
    const covers = Math.floor((binQtyByItem.get(n.itemId) ?? 0) / needed);
    min = min == null ? covers : Math.min(min, covers);
  }
  return min;
}

/**
 * A recipe's stock IS its ingredients' stock (owner rule 2026-09-16): every
 * sellable with a stk_consumption recipe gets `stockQty` replaced by the
 * bottleneck count. `warehouseId` scopes the bin sum to the org's default
 * warehouse — same scope checkStockShortfalls/postTicketStock issue from —
 * so the badge and the preflight refusal agree; null (no default warehouse
 * configured) falls back to Σ across all warehouses.
 */
async function applyRecipeAvailability(
  ctx: CoreCtx,
  rows: SellableRow[],
  warehouseId: string | null,
): Promise<void> {
  const recipeRows = rows.filter((r) => r.hasMapping);
  if (!recipeRows.length) return;
  const res = await loadIssueResolution(
    ctx,
    recipeRows.map((r) => r.productId),
  );
  const needsByProduct = new Map<string, ExplodedIssueQuantities>();
  const leafIds = new Set<string>();
  for (const r of recipeRows) {
    const exploded = explodeLineForIssue(r.productId, 1, [], res);
    needsByProduct.set(r.productId, exploded);
    for (const id of exploded.stockQtyByItem.keys()) leafIds.add(id);
    for (const id of exploded.consumptionQtyByItem.keys()) leafIds.add(id);
  }
  if (!leafIds.size) return;
  const ids = [...leafIds];
  const [bins, items] = await Promise.all([
    withOrgCore(ctx, (tx) =>
      tx
        .select({
          itemId: stkBins.itemId,
          qty: sql<number>`coalesce(sum(${stkBins.qty}), 0)::float8`,
        })
        .from(stkBins)
        .where(
          and(
            eq(stkBins.orgId, ctx.tenantId),
            inArray(stkBins.itemId, ids),
            warehouseId ? eq(stkBins.warehouseId, warehouseId) : undefined,
          ),
        )
        .groupBy(stkBins.itemId),
    ),
    withOrgCore(ctx, (tx) =>
      tx
        .select({ id: stkItems.id, unitsPerStockUom: stkItems.unitsPerStockUom })
        .from(stkItems)
        .where(and(eq(stkItems.orgId, ctx.tenantId), inArray(stkItems.id, ids))),
    ),
  ]);
  const binQtyByItem = new Map(bins.map((b) => [b.itemId, Number(b.qty)]));
  const unitsByItem = new Map(
    items.map((i) => [i.id, i.unitsPerStockUom == null ? null : Number(i.unitsPerStockUom)]),
  );
  for (const r of recipeRows) {
    const ex = needsByProduct.get(r.productId)!;
    const needs = [...ids].map((itemId) => ({
      itemId,
      stockQty: ex.stockQtyByItem.get(itemId) ?? 0,
      consumptionQty: ex.consumptionQtyByItem.get(itemId) ?? 0,
    }));
    const covers = recipeBottleneck(needs, binQtyByItem, unitsByItem);
    if (covers != null) r.stockQty = covers;
  }
}

/**
 * Preflight for submitTicket (F-something: partial-shortfall integrity).
 * Resolves the same issue lines postTicketStock would create, joins current
 * bin qty at the org's default warehouse, and returns one entry per item
 * whose requested qty exceeds what's available — empty when everything
 * covers. Never throws for infra gaps (no warehouse / stock disabled) — the
 * caller treats those as "can't check, don't block the sale", same as the
 * existing post-commit fail-soft path.
 */
function checkStockShortfalls(
  ctx: CoreCtx,
  issueLines: CreateIssueFromInvoiceLine[],
  warehouseId: string,
): Promise<StockShortfallLine[]> {
  if (!issueLines.length) return Promise.resolve([]);
  return withOrgCore(ctx, (tx) => stockShortfallsInTx(tx, ctx.tenantId, issueLines, warehouseId));
}

/** The stored shortage of a sale whose movement already left: a repeat post must keep it. */
function keptShortage(ticket: PosTicket, entryId: string): StockWarning | null {
  const warning = ticket.stockWarning as StockWarning | null;
  return warning?.items?.length ? { ...warning, code: 'negative_stock', entryId } : null;
}

/** Per-line customer choices, tolerant of legacy rows and hand-written JSON. */
function lineModifiersOf(line: PosTicketLine): LineModifier[] {
  const raw = (line as { modifiers?: unknown }).modifiers;
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (mod): mod is LineModifier =>
      !!mod &&
      typeof mod === 'object' &&
      ((mod as LineModifier).action === 'exclude' || (mod as LineModifier).action === 'add') &&
      typeof (mod as LineModifier).itemId === 'string',
  );
}

/**
 * The org's component graph + stock flags, loaded once per issue. When nothing
 * is composed this returns an empty graph, which makes every expansion the
 * identity — so the common case costs one cheap query and behaves exactly as
 * it did before Slice 1b.
 */
export async function loadComponentGraph(
  ctx: CoreCtx,
): Promise<{ byParent: Map<string, ComponentEdge[]>; isStockItem: (id: string) => boolean }> {
  const edges = await listAllComponentEdges(ctx);
  if (edges.length === 0) return { byParent: new Map(), isStockItem: () => true };

  // Only leaves that actually hold stock may be issued.
  const involved = new Set<string>(edges.flatMap((e) => [e.parentItemId, e.childItemId]));
  const flags = await withOrgCore(ctx, (tx) =>
    tx
      .select({ id: stkItems.id, isStockItem: stkItems.isStockItem })
      .from(stkItems)
      .where(and(eq(stkItems.orgId, ctx.tenantId), inArray(stkItems.id, [...involved]))),
  );
  const stockFlag = new Map(flags.map((r) => [r.id, r.isStockItem]));
  // Unknown ids are roots resolved from the catalog, not graph nodes — they are
  // real stock items by construction, so default true.
  return { byParent: edgesByParent(edges), isStockItem: (id) => stockFlag.get(id) ?? true };
}

async function loadComponentGraphTx(
  tx: CoreTx,
  ctx: CoreCtx,
): Promise<{ byParent: Map<string, ComponentEdge[]>; isStockItem: (id: string) => boolean }> {
  const edges = await listAllComponentEdgesInTx(tx, ctx);
  if (edges.length === 0) return { byParent: new Map(), isStockItem: () => true };
  const involved = new Set<string>(edges.flatMap((e) => [e.parentItemId, e.childItemId]));
  const flags = await tx
    .select({ id: stkItems.id, isStockItem: stkItems.isStockItem })
    .from(stkItems)
    .where(and(eq(stkItems.orgId, ctx.tenantId), inArray(stkItems.id, [...involved])));
  const stockFlag = new Map(flags.map((r) => [r.id, r.isStockItem]));
  return { byParent: edgesByParent(edges), isStockItem: (id) => stockFlag.get(id) ?? true };
}

/**
 * Idempotent post-commit stock engine — both the retry endpoint and the
 * post-commit fail-soft hook in submitTicket call this. Models the same
 * state machine as realizeAccruals in stock-accruals.service.ts: an entry
 * already stamped on the ticket is a no-op; a source-stamped entry left by a
 * prior attempt is found (submitted → stamp, draft → retry-submit) before
 * anything new is created; only a truly fresh ticket resolves lines and
 * creates one.
 */
export function postTicketStock(
  ctx: CoreCtx,
  ticketId: string,
  actor: Actor,
): Promise<{ entryId: string | null; stockWarning: StockWarning | null }> {
  return withOrgCore(ctx, async (tx) =>
    postTicketStockInTx(tx, ctx, await lockStockWrite(tx, ctx), ticketId, actor),
  );
}

/**
 * Same-transaction post (spec 124 seam, F5 grouped recovery). Re-reads the source ticket, an existing
 * submitted/draft entry and the current rules AFTER the gate pair, in the passed transaction: an
 * already-stamped or submitted source is returned/stamped once (never a second entry), an existing
 * draft submits its stored lines (changed recipes are ignored, as today), and only a genuinely absent
 * source resolves lines. A domain refusal (StockError) is thrown before any ledger write, so the
 * established draft + warning outcome still commits with the transaction.
 */
export async function postTicketStockInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  guard: StockWriteGuard,
  ticketId: string,
  actor: Actor,
): Promise<{ entryId: string | null; stockWarning: StockWarning | null }> {
  const result = await postTicketStockBodyInTx(tx, ctx, guard, ticketId, actor);
  // TODO(handoff): since #1678 a sale charged short keeps its warning after its stock is posted, so its
  // stock work stays blocked until the sale is voided, and a stock cost correction refuses for that
  // organization until then. minion-meta proposals/2026-12-27-hub-short-sale-keeps-stock-work-open.md
  await settleStockWorkInTx(
    tx,
    ctx,
    'pos',
    ticketId,
    result.stockWarning ? 'blocked' : 'settled',
    result.stockWarning?.code ?? null,
  );
  return result;
}

async function postTicketStockBodyInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  guard: StockWriteGuard,
  ticketId: string,
  actor: Actor,
): Promise<{ entryId: string | null; stockWarning: StockWarning | null }> {
  assertStockWriteGuard(tx, ctx, guard);
  // TODO(handoff): no two-backend native test of poster-vs-void (job-stock fixture has no POS tables);
  // see meta proposals/2026-11-14-hub-till-corrections-followups.md.
  // Row lock (after the stock gate, the same order as the correction path): a concurrent void either
  // waits for this post to commit (and then cancels the entry) or commits first and is seen here.
  const ticket = await loadTicketRowInTx(tx, ctx, ticketId, { forUpdate: true });
  if (!ticket) throw new PosError('ticket not found', 'not_found');
  if (ticket.status === 'void') throw new PosError('ticket is void', 'already_void');
  if (isImportedTicket(ticket)) return { entryId: null, stockWarning: null };

  if (ticket.stockEntryId) {
    // A stamp left on a cancelled (or vanished) entry is an interrupted
    // rebuild, not a posted sale: fall through and post again (spec 120).
    const stamped = await getEntryInTx(tx, ctx, ticket.stockEntryId);
    if (stamped && stamped.entry.status !== 'cancelled') {
      const stockWarning = keptShortage(ticket, ticket.stockEntryId);
      if (ticket.stockWarning)
        await stampTicketStockInTx(tx, ctx, ticketId, {
          stockEntryId: ticket.stockEntryId,
          stockWarning,
        });
      return { entryId: ticket.stockEntryId, stockWarning };
    }
  }

  const existing = await findEntryBySourceInTx(tx, ctx, 'pos', ticketId);
  if (existing?.status === 'submitted') {
    const stockWarning = keptShortage(ticket, existing.id);
    await stampTicketStockInTx(tx, ctx, ticketId, { stockEntryId: existing.id, stockWarning });
    return { entryId: existing.id, stockWarning };
  }
  if (existing?.status === 'draft') {
    try {
      const { entry: submitted } = await submitEntryInTx(tx, ctx, guard, existing.id, actor);
      const stockWarning = keptShortage(ticket, submitted.id);
      await stampTicketStockInTx(tx, ctx, ticketId, { stockEntryId: submitted.id, stockWarning });
      return { entryId: submitted.id, stockWarning };
    } catch (e) {
      if (!(e instanceof StockError)) throw e;
      const items = (ticket.stockWarning as StockWarning | null)?.items;
      const warning: StockWarning = {
        code: e.code,
        message: e.message,
        draftEntryId: existing.id,
        ...(items && { items }),
      };
      await stampTicketStockInTx(tx, ctx, ticketId, { stockEntryId: null, stockWarning: warning });
      return { entryId: null, stockWarning: warning };
    }
  }

  const lines = await tx
    .select()
    .from(posTicketLines)
    .where(and(eq(posTicketLines.orgId, ctx.tenantId), eq(posTicketLines.ticketId, ticketId)));
  const issueLines = await resolveIssueLinesTx(tx, ctx, lines);
  if (!issueLines.length) {
    await stampTicketStockInTx(tx, ctx, ticketId, { stockEntryId: null, stockWarning: null });
    return { entryId: null, stockWarning: null };
  }

  const warehouseId = await defaultWarehouseInTx(tx, ctx.tenantId);
  if (!warehouseId) {
    const warning: StockWarning = { code: 'no_warehouse', message: 'no default warehouse' };
    await stampTicketStockInTx(tx, ctx, ticketId, { stockEntryId: null, stockWarning: warning });
    return { entryId: null, stockWarning: warning };
  }

  // Never drop the whole entry for one short item (F-partial-stock-shortfall).
  // submitTicket already refused the sale up front on a shortfall it could
  // see; this is a FRESH check, right before the actual issue, under the
  // stock gate, so a line that only went short in the race window is cut to
  // what is available here rather than aborting the single all-or-nothing entry.
  // TODO(handoff): the ticket (money) and the stock issue are still two
  // transactions; the gate narrows that window for corrections but closing it
  // fully means moving the issue into the ticket-insert transaction.
  // Whatever is on the shelf leaves; the rest stays flagged on the sale (owner, 24 Dec 2026).
  const covered = await coverShortLinesInTx(tx, ctx.tenantId, issueLines, warehouseId);
  const coveredIssueLines = covered.lines;
  const shortfalls = await deductedPerLineInTx(tx, ctx, lines, covered.shortfalls);
  const shortfallWarning: StockWarning | null = shortfalls.length
    ? {
        code: 'negative_stock',
        message: saleShortageMessage(shortfalls),
        items: shortfalls,
      }
    : null;

  if (!coveredIssueLines.length) {
    await stampTicketStockInTx(tx, ctx, ticketId, {
      stockEntryId: null,
      stockWarning: shortfallWarning,
    });
    return { entryId: null, stockWarning: shortfallWarning };
  }

  try {
    const draft = await createSourcedIssueInTx(tx, ctx, guard, {
      source: 'pos',
      sourceId: ticketId,
      warehouseId,
      lines: coveredIssueLines,
      partyId: ticket.partyId,
      note: ticket.humanId,
      submit: true,
      actor,
      metadata: {
        ticketId,
        ...leftToVisits(lines, await markedLineIdsInTx(tx, ctx.tenantId, lines)),
      },
    });
    const { entry } = await submitEntryInTx(tx, ctx, guard, draft.id, actor);
    const stockWarning = shortfallWarning && { ...shortfallWarning, entryId: entry.id };
    await stampTicketStockInTx(tx, ctx, ticketId, { stockEntryId: entry.id, stockWarning });
    return { entryId: entry.id, stockWarning };
  } catch (e) {
    if (!(e instanceof StockError)) throw e;
    // ponytail: no follow-up lookup to recover a draftEntryId left behind by a
    // refused submit — the next post finds the draft itself via the source lookup above.
    const warning: StockWarning = {
      code: e.code,
      message: e.message,
      ...(shortfalls.length && { items: shortfalls }),
    };
    await stampTicketStockInTx(tx, ctx, ticketId, { stockEntryId: null, stockWarning: warning });
    return { entryId: null, stockWarning: warning };
  }
}

// ---- rebuild a sale's stock movement (meta spec 120, S2) ----

export interface RepostPreview {
  /** The live movement the sale is stamped with. */
  entryId: string;
  stockWarning: StockWarning | null;
  /** What the live movement issued, by item, in stock units. */
  oldByItem: Map<string, number>;
  /** What the current rule would issue, by item, in stock units. */
  newByItem: Map<string, number>;
  /** Every item a treatment line of this sale consumes through its recipe. */
  serviceItemIds: Set<string>;
}

export interface RepostChange {
  itemId: string;
  old: number;
  new: number;
  diff: number;
}

const REPOST_TOLERANCE = 0.0001;

/** Pure: what a rebuild would change, and which of those changes it must not
 *  make. A decrease is allowed only on `allowedItemIds`; an increase only on
 *  `allowIncreaseItemIds` (a swap's new product). */
export function planRepost(
  oldByItem: Map<string, number>,
  newByItem: Map<string, number>,
  opts: { allowedItemIds: Set<string>; allowIncreaseItemIds?: Set<string> },
): { changes: RepostChange[]; drift: RepostChange[] } {
  const changes: RepostChange[] = [];
  const drift: RepostChange[] = [];
  for (const itemId of new Set([...oldByItem.keys(), ...newByItem.keys()])) {
    const old = oldByItem.get(itemId) ?? 0;
    const next = newByItem.get(itemId) ?? 0;
    const diff = round4(next - old);
    if (Math.abs(diff) <= REPOST_TOLERANCE) continue;
    const change = { itemId, old, new: next, diff };
    changes.push(change);
    const allowed =
      diff > 0
        ? Boolean(opts.allowIncreaseItemIds?.has(itemId))
        : opts.allowedItemIds.has(itemId) || Boolean(opts.allowIncreaseItemIds?.has(itemId));
    if (!allowed) drift.push(change);
  }
  return { changes, drift };
}

/** Read-only: the sale's live movement against what the current rule issues. */
export async function previewTicketRepost(ctx: CoreCtx, ticketId: string): Promise<RepostPreview> {
  const ticket = await loadTicketRow(ctx, ticketId);
  if (!ticket) throw new PosError('ticket not found', 'not_found');
  if (ticket.status === 'void') throw new PosError('ticket is void', 'already_void');
  const live = ticket.stockEntryId ? await getEntry(ctx, ticket.stockEntryId) : null;
  if (!live || live.entry.status !== 'submitted')
    throw new PosError('the sale has no live stock movement', 'no_stock_entry');

  const lines = await withOrgCore(ctx, (tx) =>
    tx
      .select()
      .from(posTicketLines)
      .where(and(eq(posTicketLines.orgId, ctx.tenantId), eq(posTicketLines.ticketId, ticketId))),
  );
  const issueLines = await resolveIssueLines(ctx, lines);

  const serviceLines = lines.filter((l) => l.kind !== 'product' && l.finProductId);
  const serviceItemIds = new Set<string>();
  if (serviceLines.length) {
    const res = await loadIssueResolution(ctx, [
      ...new Set(serviceLines.map((l) => l.finProductId as string)),
    ]);
    for (const l of serviceLines) {
      const ex = explodeLineForIssue(l.finProductId as string, Number(l.qty), [], res);
      for (const id of ex.stockQtyByItem.keys()) serviceItemIds.add(id);
      for (const id of ex.consumptionQtyByItem.keys()) serviceItemIds.add(id);
    }
  }

  const convertIds = [
    ...new Set(issueLines.filter((l) => l.qtyConsumption != null).map((l) => l.itemId)),
  ];
  const items = convertIds.length
    ? await withOrgCore(ctx, (tx) =>
        tx
          .select({ id: stkItems.id, unitsPerStockUom: stkItems.unitsPerStockUom })
          .from(stkItems)
          .where(and(eq(stkItems.orgId, ctx.tenantId), inArray(stkItems.id, convertIds))),
      )
    : [];
  const unitsByItem = new Map(
    items.map((i) => [i.id, i.unitsPerStockUom == null ? null : Number(i.unitsPerStockUom)]),
  );

  const oldByItem = new Map<string, number>();
  for (const l of live.lines)
    oldByItem.set(l.itemId, round4((oldByItem.get(l.itemId) ?? 0) + Number(l.qty)));
  const newByItem = new Map<string, number>();
  for (const l of issueLines) {
    const qty =
      l.qtyConsumption != null
        ? consumptionToStockQty(
            { unitsPerStockUom: unitsByItem.get(l.itemId) ?? null },
            l.qtyConsumption,
          )
        : l.qty;
    newByItem.set(l.itemId, round4((newByItem.get(l.itemId) ?? 0) + qty));
  }
  return {
    entryId: live.entry.id,
    stockWarning: (ticket.stockWarning as StockWarning | null) ?? null,
    oldByItem,
    newByItem,
    serviceItemIds,
  };
}

// ---- swap a product on a submitted sale (meta spec 120, S4) ----

/** The visit's product row follows the sale line. When the visit already
 *  carries the target product the old row is dropped (unique per visit). */
async function moveVisitProduct(
  tx: CoreTx,
  orgId: string,
  bookingId: string,
  from: string,
  to: string,
): Promise<void> {
  const row = and(
    eq(schedBookingProducts.orgId, orgId),
    eq(schedBookingProducts.bookingId, bookingId),
    eq(schedBookingProducts.productId, from),
  );
  const [taken] = await tx
    .select({ id: schedBookingProducts.id })
    .from(schedBookingProducts)
    .where(
      and(
        eq(schedBookingProducts.orgId, orgId),
        eq(schedBookingProducts.bookingId, bookingId),
        eq(schedBookingProducts.productId, to),
      ),
    )
    .limit(1);
  if (taken) await tx.delete(schedBookingProducts).where(row);
  else
    await tx.update(schedBookingProducts).set({ productId: to, updatedAt: new Date() }).where(row);
}

/** The guard chain every fiscal edit runs; `lock` holds the sale for the write. */
async function assertTicketCorrectableInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  ticketId: string,
  lock: boolean,
) {
  const q = tx
    .select()
    .from(posTickets)
    .where(and(eq(posTickets.id, ticketId), eq(posTickets.orgId, ctx.tenantId)))
    .limit(1);
  const [ticket] = lock ? await q.for('update') : await q;
  if (!ticket) throw new PosError('ticket not found', 'not_found');
  const [shift] = await tx
    .select({ status: posShifts.status })
    .from(posShifts)
    .where(and(eq(posShifts.id, ticket.shiftId), eq(posShifts.orgId, ctx.tenantId)))
    .limit(1);
  const emissions = await tx
    .select({ status: posEmissions.status, environment: posEmissions.environment })
    .from(posEmissions)
    .where(and(eq(posEmissions.orgId, ctx.tenantId), eq(posEmissions.ticketId, ticketId)));
  assertTicketMutable(
    {
      ticket,
      shiftStatus: shift?.status ?? 'closed',
      // A test-environment document binds nothing: only a real one that
      // did not end in error makes the product a fiscal fact.
      emitted: emissions.some((e) => e.status !== 'error' && e.environment !== 'beta'),
      periodLocked: await isTicketPeriodLocked(tx, ctx.tenantId, ticket.submittedAt),
    },
    { fiscal: true },
  );
  return ticket;
}
// ---- shared sale-variant correction engine (spec 124; the service in stock-corrections.service.ts owns hashes/receipts) ----

export interface SaleVariantPlan {
  ticket: PosTicket;
  line: PosTicketLine;
  oldProductId: string;
  newProduct: { id: string; name: string };
  movesStock: boolean;
  /** The live movement being replaced (null for a stockless swap). */
  liveEntryId: string | null;
  frozenOriginal: FrozenLine[];
  oldByItem: Record<string, number>;
  newByItem: Record<string, number>;
  /** Replacement issue lines: frozen originals minus the old product plus the new one. */
  newLines: FrozenLine[];
  checkpointPhysicalAt?: Date;
  checkpointByItem?: Record<string, string>;
  warehouseId: string | null;
  /** The visit's booking that carries the planned products. */
  visitBookingId: string | null;
  visitRows: { id: string; productId: string; qty: string }[];
}

type PlanInput = { lineId: string; expectedProductId: string; productId: string; lock: boolean };

/** Stock-unit quantities by item for one exploded line (consumption units converted by the item's factor). */
async function stockMapOf(
  tx: CoreTx,
  ctx: CoreCtx,
  ex: ExplodedIssueQuantities,
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (const [id, q] of ex.stockQtyByItem) out.set(id, round4((out.get(id) ?? 0) + q));
  const ids = [...ex.consumptionQtyByItem.keys()];
  const items = ids.length
    ? await tx
        .select({ id: stkItems.id, unitsPerStockUom: stkItems.unitsPerStockUom })
        .from(stkItems)
        .where(and(eq(stkItems.orgId, ctx.tenantId), inArray(stkItems.id, ids)))
    : [];
  const units = new Map(
    items.map((i) => [i.id, i.unitsPerStockUom == null ? null : Number(i.unitsPerStockUom)]),
  );
  for (const [id, q] of ex.consumptionQtyByItem)
    out.set(
      id,
      round4(
        (out.get(id) ?? 0) + consumptionToStockQty({ unitsPerStockUom: units.get(id) ?? null }, q),
      ),
    );
  return out;
}

/**
 * Read-only plan of a same-price product swap on ONE sale line, inside the caller's transaction (a READ
 * ONLY snapshot for preview, the gated write transaction for apply with `lock: true`). Every refusal
 * the legacy swap raised is raised here BEFORE any write: PosError codes `not_found`, the
 * assertTicketMutable chain, `line_not_product`, `line_changed`, `price_differs`, `stock_drift`,
 * `negative_stock`. Replacement lines are the FROZEN original lines transformed by the two products'
 * items; a changed recipe since the sale is refused (`stock_drift`), never regenerated.
 */
export async function planSaleVariantInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  input: PlanInput,
): Promise<SaleVariantPlan> {
  const [lineRow] = await tx
    .select()
    .from(posTicketLines)
    .where(and(eq(posTicketLines.id, input.lineId), eq(posTicketLines.orgId, ctx.tenantId)))
    .limit(1);
  if (!lineRow) throw new PosError('line not found', 'not_found');
  const ticketId = lineRow.ticketId;
  const ticket = await assertTicketCorrectableInTx(tx, ctx, ticketId, input.lock);
  const [lineQ] = await tx
    .select()
    .from(posTicketLines)
    .where(and(eq(posTicketLines.id, input.lineId), eq(posTicketLines.orgId, ctx.tenantId)))
    .limit(1);
  const line = lineQ ?? lineRow;
  if (line.kind !== 'product' || !line.finProductId)
    throw new PosError('only a product line can be swapped', 'line_not_product');
  if (line.finProductId !== input.expectedProductId)
    throw new PosError('the line changed since it was read', 'line_changed');
  const products = await tx
    .select({
      id: finProducts.id,
      name: finProducts.name,
      kind: finProducts.kind,
      active: finProducts.active,
      unitPrice: finProducts.unitPrice,
    })
    .from(finProducts)
    .where(
      and(
        eq(finProducts.orgId, ctx.tenantId),
        inArray(finProducts.id, [line.finProductId, input.productId]),
      ),
    );
  const oldProduct = products.find((p) => p.id === line.finProductId);
  const newProduct = products.find((p) => p.id === input.productId);
  if (!newProduct || !newProduct.active) throw new PosError('product not found', 'not_found');
  if (newProduct.kind !== 'product')
    throw new PosError('the replacement must be a product', 'line_not_product');
  if (round2(Number(oldProduct?.unitPrice ?? 0)) !== round2(Number(newProduct.unitPrice ?? 0)))
    throw new PosError('the replacement has a different price', 'price_differs');
  if (newProduct.id === line.finProductId)
    throw new PosError('the replacement is the product already on the line', 'line_changed');

  const oldProductId = line.finProductId;
  const res = await loadIssueResolutionTx(tx, ctx, [oldProductId, newProduct.id]);
  const qty = Number(line.qty);
  const oldEx = explodeLineForIssue(oldProductId, qty, [], res);
  const newEx = explodeLineForIssue(newProduct.id, qty, [], res);
  const oldMap = await stockMapOf(tx, ctx, oldEx);
  const newMap = await stockMapOf(tx, ctx, newEx);
  const movesStock = oldMap.size > 0 || newMap.size > 0;

  const visitRows = line.bookingId
    ? await plannedProductRowsInTx(tx, ctx.tenantId, line.bookingId, [oldProductId, newProduct.id])
    : [];
  const planned = visitRows.filter((r) => r.productId === oldProductId);
  const visitBookingId =
    (planned.find((r) => r.bookingId === line.bookingId) ?? planned[0])?.bookingId ??
    line.bookingId;
  const base = {
    ticket,
    line,
    oldProductId,
    visitBookingId,
    newProduct: { id: newProduct.id, name: newProduct.name },
    visitRows: visitRows
      .filter((r) => r.bookingId === visitBookingId)
      .map((r) => ({ id: r.id, productId: r.productId, qty: String(r.qty) })),
    oldByItem: Object.fromEntries(oldMap),
    newByItem: Object.fromEntries(newMap),
  };
  if (!movesStock)
    return {
      ...base,
      movesStock: false,
      liveEntryId: null,
      frozenOriginal: [],
      newLines: [],
      warehouseId: null,
    };

  const drift = (why: string) =>
    new PosError(`the sale's stock cannot be corrected in place: ${why}`, 'stock_drift');
  // Per-line modifiers name items of the OLD recipe; they do not carry over.
  if (lineModifiersOf(line).length) throw drift('the line has modifiers');
  if (!ticket.stockEntryId) throw drift('the sale has no stock movement');
  const live = await getEntryInTx(tx, ctx, ticket.stockEntryId, { forUpdate: input.lock });
  if (!live || live.entry.status !== 'submitted')
    throw new PosError('the sale has no live stock movement', 'no_stock_entry');
  // Recipes unchanged since the sale: regenerating the CURRENT rule must reproduce the live movement.
  const ticketLines = await tx
    .select()
    .from(posTicketLines)
    .where(and(eq(posTicketLines.orgId, ctx.tenantId), eq(posTicketLines.ticketId, ticketId)));
  const issue = await resolveIssueLinesTx(tx, ctx, ticketLines);
  const regenerated = new Map<string, number>();
  const conv = issue.filter((l) => l.qtyConsumption != null).map((l) => l.itemId);
  const unitRows = conv.length
    ? await tx
        .select({ id: stkItems.id, unitsPerStockUom: stkItems.unitsPerStockUom })
        .from(stkItems)
        .where(and(eq(stkItems.orgId, ctx.tenantId), inArray(stkItems.id, conv)))
    : [];
  const unitsByItem = new Map(
    unitRows.map((i) => [i.id, i.unitsPerStockUom == null ? null : Number(i.unitsPerStockUom)]),
  );
  for (const l of issue) {
    const q =
      l.qtyConsumption != null
        ? consumptionToStockQty(
            { unitsPerStockUom: unitsByItem.get(l.itemId) ?? null },
            l.qtyConsumption,
          )
        : l.qty;
    regenerated.set(l.itemId, round4((regenerated.get(l.itemId) ?? 0) + q));
  }
  const liveByItem = new Map<string, number>();
  for (const l of live.lines)
    liveByItem.set(l.itemId, round4((liveByItem.get(l.itemId) ?? 0) + Number(l.qty)));
  if (planRepost(liveByItem, regenerated, { allowedItemIds: new Set() }).changes.length)
    throw drift('its recipes changed since the sale');

  const frozenOriginal: FrozenLine[] = live.lines.map((l) => ({
    itemId: l.itemId,
    qty: Number(l.qty),
    fromWarehouseId: l.fromWarehouseId as string,
  }));
  const warehouseId = frozenOriginal[0]?.fromWarehouseId ?? null;
  if (!warehouseId) throw drift('the live movement has no issue warehouse');
  const newLines = transformFrozenIssueLines(frozenOriginal, oldMap, newMap, warehouseId).map(
    (l) => l,
  );
  const checkpointsOn = stockCheckpointsEnabled(ctx.tenantId);
  const checkpointPhysicalAt = live.entry.physicalAt ?? live.entry.postedAt;
  if (
    !checkpointsOn &&
    live.entry.physicalAt &&
    (await checkpointsForEntry(tx, ctx.tenantId, live.entry.id)).some(
      (skip) => skip.phase === 'submit',
    )
  )
    throw drift('the movement has stock checkpoint skips and checkpoints are switched off');
  const covered =
    checkpointsOn && checkpointPhysicalAt
      ? await checkpointsForBins(
          tx,
          ctx.tenantId,
          [...frozenOriginal, ...newLines].map((l) => binKey(l.itemId, l.fromWarehouseId)),
          checkpointPhysicalAt,
        )
      : null;
  const shortfalls = await stockShortfallsInTx(
    tx,
    ctx.tenantId,
    [
      ...[...newEx.stockQtyByItem].map(([itemId, q]) => ({ itemId, qty: round4(q) })),
      ...[...newEx.consumptionQtyByItem].map(([itemId, q]) => ({
        itemId,
        qty: round4(q),
        qtyConsumption: round4(q),
      })),
    ],
    warehouseId,
  );
  if (shortfalls.length)
    throw new PosError('the replacement is out of stock', 'negative_stock', shortfalls);
  return {
    ...base,
    movesStock: true,
    liveEntryId: live.entry.id,
    frozenOriginal,
    newLines,
    warehouseId,
    ...(checkpointsOn && checkpointPhysicalAt ? { checkpointPhysicalAt } : {}),
    ...(covered?.size
      ? {
          checkpointByItem: Object.fromEntries(
            [...covered.values()].map((c) => [c.itemId, c.countLineId]),
          ),
        }
      : {}),
  };
}

export interface SaleVariantEffects {
  sourceEntryId: string | null;
  replacementEntryId: string | null;
  visitProduct: {
    bookingId: string;
    action: 'moved' | 'merged' | 'absent';
    fromRow: { id: string; productId: string; qty: string } | null;
    toRow: { id: string; productId: string; qty: string } | null;
  } | null;
}

/**
 * Write a plan inside the gated transaction. Order: line, visit product, then cancel -> create ->
 * submit -> stamp on ONE shared locked-bin context. Both-empty swaps touch no entry or bin.
 */
export async function applySaleVariantPlanInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  guard: StockWriteGuard,
  plan: SaleVariantPlan,
  opts: { actor: Actor; operationKey: string },
): Promise<SaleVariantEffects> {
  assertStockWriteGuard(tx, ctx, guard);
  const { ticket, line, oldProductId, newProduct } = plan;
  const updated = await tx
    .update(posTicketLines)
    .set({ finProductId: newProduct.id, description: newProduct.name })
    .where(
      and(
        eq(posTicketLines.id, line.id),
        eq(posTicketLines.ticketId, ticket.id),
        eq(posTicketLines.orgId, ctx.tenantId),
        eq(posTicketLines.finProductId, oldProductId),
      ),
    )
    .returning({ id: posTicketLines.id });
  if (!updated.length) throw new PosError('the line changed since it was read', 'line_changed');

  let visitProduct: SaleVariantEffects['visitProduct'] = null;
  if (plan.visitBookingId) {
    const fromRow = plan.visitRows.find((r) => r.productId === oldProductId) ?? null;
    const toRow = plan.visitRows.find((r) => r.productId === newProduct.id) ?? null;
    // moveVisitProduct changes nothing when the booking has no row for the old product ('absent').
    await moveVisitProduct(tx, ctx.tenantId, plan.visitBookingId, oldProductId, newProduct.id);
    visitProduct = {
      bookingId: plan.visitBookingId,
      action: !fromRow ? 'absent' : toRow ? 'merged' : 'moved',
      fromRow,
      toRow,
    };
  }

  let replacementEntryId: string | null = null;
  if (plan.movesStock && plan.liveEntryId) {
    const bins = await lockBinsInTx(tx, ctx, guard, [
      ...plan.frozenOriginal.map((l) => ({ itemId: l.itemId, warehouseId: l.fromWarehouseId })),
      ...plan.newLines.map((l) => ({ itemId: l.itemId, warehouseId: l.fromWarehouseId })),
    ]);
    const reversed = await cancelEntryInTx(tx, ctx, guard, plan.liveEntryId, opts.actor, { bins });
    const { leftToVisits: left } = (reversed?.metadata ?? {}) as { leftToVisits?: string[] };
    if (!plan.newLines.length) {
      await stampTicketStockInTx(tx, ctx, ticket.id, { stockEntryId: null, stockWarning: null });
    } else {
      // The original is cancelled first, so a live duplicate means a competing movement: refuse and roll back.
      if (await findEntryBySourceInTx(tx, ctx, 'pos', ticket.id))
        throw new StockError('a stock issue already exists for this source', 'duplicate_source');
      const draft = await createEntryInTx(
        tx,
        ctx,
        guard,
        {
          type: 'issue',
          partyId: ticket.partyId,
          note: ticket.humanId,
          metadata: {
            source: 'pos',
            sourceId: ticket.id,
            ticketId: ticket.id,
            correctionOf: plan.liveEntryId,
            correctionOperationKey: opts.operationKey,
            ...(left ? { leftToVisits: left } : {}),
          },
          lines: plan.newLines.map((l) => ({
            itemId: l.itemId,
            qty: l.qty,
            fromWarehouseId: l.fromWarehouseId,
          })),
        },
        opts.actor,
      );
      const { entry } = await submitEntryInTx(tx, ctx, guard, draft.id, opts.actor, {
        bins,
        physicalAt: plan.checkpointPhysicalAt,
      });
      replacementEntryId = entry.id;
      await stampTicketStockInTx(tx, ctx, ticket.id, {
        stockEntryId: entry.id,
        stockWarning: null,
      });
    }
  }
  await recordAuditInTx(tx, ctx, {
    refType: 'pos_ticket',
    refId: ticket.id,
    op: 'update',
    changes: [
      {
        field: `line.${line.id}.product`,
        label: 'Producto',
        old: line.description,
        new: newProduct.name,
      },
    ],
    actor: opts.actor,
  });
  return { sourceEntryId: plan.liveEntryId, replacementEntryId, visitProduct };
}

// ---- packages, plans, client credit (spec §3) ----

/**
 * The payment-method id that draws on `pos_client_ledger` instead of a real
 * tender. Registered per-org as an ordinary `pos_settings.methods` entry with
 * `takesTendered = false` (spec §3.5), so the ID IS the contract — an org must
 * not name a credit-CARD method `credit`.
 */
// TODO(handoff): the id is the ONLY signal. An org that names a credit-CARD
// method `credit` would silently draw down stored value on every card sale.
/** `fin_products.metadata.packageValidityDays` — absent/invalid = no expiry. */
export function packageValidityDays(metadata: unknown): number | null {
  const raw = (metadata as Record<string, unknown> | null | undefined)?.packageValidityDays;
  const n = Number(raw);
  return raw == null || !Number.isFinite(n) || n <= 0 ? null : Math.floor(n);
}

interface PackageSpec {
  edges: PackageEdge[];
  validityDays: number | null;
}

/**
 * Which of these sellables are PACKAGES — i.e. carry `fin_product_components`
 * edges — plus their validity window.
 *
 * Read OUTSIDE the money transaction on purpose: catalog composition is
 * slow-moving config, while the grant rows it drives are still written inside
 * the tx, so a sale can never half-commit. Costs nothing for a ticket whose
 * lines carry no product at all.
 */
async function resolvePackageSpecs(
  ctx: CoreCtx,
  productIds: string[],
): Promise<Map<string, PackageSpec>> {
  if (!productIds.length) return new Map();
  const rows = await withOrgCore(ctx, (tx) =>
    tx
      .select({
        bundleProductId: finProductComponents.bundleProductId,
        childProductId: finProductComponents.childProductId,
        qty: finProductComponents.qty,
        metadata: finProducts.metadata,
      })
      .from(finProductComponents)
      .innerJoin(finProducts, eq(finProducts.id, finProductComponents.bundleProductId))
      .where(
        and(
          eq(finProductComponents.orgId, ctx.tenantId),
          inArray(finProductComponents.bundleProductId, productIds),
        ),
      ),
  );
  const out = new Map<string, PackageSpec>();
  for (const r of rows) {
    const spec = out.get(r.bundleProductId) ?? {
      edges: [],
      validityDays: packageValidityDays(r.metadata),
    };
    spec.edges.push({ childProductId: r.childProductId, qty: Number(r.qty) });
    out.set(r.bundleProductId, spec);
  }
  return out;
}

/**
 * Every plan a ticket's lines claim must exist IN THIS ORG and still be open —
 * `plan_id` is a plain uuid column, so an unchecked id from the wire would
 * otherwise let a caller attach money to another tenant's plan.
 */
async function assertPlansUsable(ctx: CoreCtx, planIds: string[]): Promise<void> {
  if (!planIds.length) return;
  const rows = await withOrgCore(ctx, (tx) =>
    tx
      .select({
        id: posPaymentPlans.id,
        status: posPaymentPlans.status,
        currency: posPaymentPlans.currency,
        totalAmount: posPaymentPlans.totalAmount,
      })
      .from(posPaymentPlans)
      .where(and(eq(posPaymentPlans.orgId, ctx.tenantId), inArray(posPaymentPlans.id, planIds))),
  );
  if (rows.length !== planIds.length) throw new PosError('plan not found', 'not_found');
  for (const plan of rows) {
    requirePosCurrency(plan.currency);
    storedMinorNumber(storedMoneyMinor(plan.totalAmount, true));
  }
  if (rows.some((r) => r.status === 'cancelled'))
    throw new PosError('plan is cancelled', 'plan_cancelled');
}

/**
 * The preflight above is only a friendly error. Money authority is this
 * transaction-scoped recheck after settings and wallet identity have been
 * serialized. Locking the rows keeps their owner, currency and status stable
 * until every ticket line is committed or the whole transaction rolls back.
 */
async function assertPlansUsableInTx(
  tx: CoreTx,
  orgId: string,
  payments: ReadonlyMap<string, bigint>,
  lines: readonly TicketLineInput[],
  identity: CanonicalWalletIdentity | null,
  currency: string,
): Promise<string[]> {
  const planIds = [...payments.keys()];
  if (!planIds.length) return [];
  if (!identity) throw new PosError('plan payment needs an identified client', 'client_required');
  const rows = await tx
    .select({
      id: posPaymentPlans.id,
      status: posPaymentPlans.status,
      currency: posPaymentPlans.currency,
      totalAmount: posPaymentPlans.totalAmount,
    })
    .from(posPaymentPlans)
    .where(
      and(
        eq(posPaymentPlans.orgId, orgId),
        inArray(posPaymentPlans.id, planIds),
        walletOwnedPredicate(orgId, identity, posPaymentPlans),
      ),
    )
    .orderBy(posPaymentPlans.id)
    .for('update');
  if (rows.length !== planIds.length) throw new PosError('plan not found', 'not_found');
  const settled: string[] = [];
  for (const plan of rows) {
    const planCurrency = requirePosCurrency(plan.currency);
    const principal = storedMoneyMinor(plan.totalAmount, true);
    if (plan.status === 'cancelled') throw new PosError('plan is cancelled', 'plan_cancelled');
    if (plan.status === 'settled') throw new PosError('plan is settled', 'plan_settled');
    if (planCurrency !== currency)
      throw new PosError('plan currency does not match this sale', 'plan_currency_mismatch');
    const paid = (await paidLinesInTx(tx, orgId, plan.id)).reduce(
      (sum, line) => sum + storedMoneyMinor(line.total),
      0n,
    );
    if (
      lines.some(
        (line) =>
          line.planId?.toLowerCase() === plan.id &&
          line.planRemaining !== undefined &&
          moneyMinor(line.planRemaining) !== principal - paid,
      )
    )
      throw new PosError('The plan balance changed. Review the sale.', 'plan_balance_changed');
    const next = paid + (payments.get(plan.id) ?? 0n);
    if (next > principal)
      throw new PosError('This payment exceeds the remaining plan balance.', 'plan_overpayment');
    if (next === principal) settled.push(plan.id);
  }
  return settled;
}

/**
 * Same trust-boundary check for `redemption_id`: ours, not already handed back,
 * and not already billed on another ticket.
 *
 * This is the EARLY, friendly check. The race-free one is the conditional
 * `set ticket_id where ticket_id is null` inside the money transaction
 * (`stampRedemptionInTx`) — two clerks ringing the same drawn session up at
 * once both pass here and the second one loses at the UPDATE.
 */
async function assertRedemptionsUsable(ctx: CoreCtx, redemptionIds: string[]): Promise<void> {
  if (!redemptionIds.length) return;
  const rows = await withOrgCore(ctx, (tx) =>
    tx
      .select({ id: posPackageRedemptions.id, ticketId: posPackageRedemptions.ticketId })
      .from(posPackageRedemptions)
      .where(
        and(
          eq(posPackageRedemptions.orgId, ctx.tenantId),
          inArray(posPackageRedemptions.id, redemptionIds),
          isNull(posPackageRedemptions.reversedAt),
        ),
      ),
  );
  if (rows.length !== redemptionIds.length)
    throw new PosError('redemption not found or already reversed', 'not_found');
  if (rows.some((r) => r.ticketId))
    throw new PosError('session is already billed on another ticket', 'redemption_already_billed');
}

interface OwnedRedemption {
  id: string;
  grantId: string;
}

/**
 * Recheck every package draw against the canonical wallet inside the money
 * transaction. The source ticket join is also the immutable grant-currency
 * authority: a missing, foreign or corrupt source is never accepted as a
 * usable session.
 */
async function assertRedemptionsUsableInTx(
  tx: CoreTx,
  orgId: string,
  redemptionIds: string[],
  identity: CanonicalWalletIdentity | null,
): Promise<Map<string, OwnedRedemption>> {
  if (!redemptionIds.length) return new Map();
  if (!identity)
    throw new PosError('package redemption needs an identified client', 'client_required');
  const rows = await tx
    .select({
      id: posPackageRedemptions.id,
      grantId: posPackageRedemptions.grantId,
      ticketId: posPackageRedemptions.ticketId,
      sourceCurrency: posTickets.currency,
    })
    .from(posPackageRedemptions)
    .innerJoin(
      posPackageGrants,
      and(
        eq(posPackageGrants.orgId, orgId),
        eq(posPackageGrants.id, posPackageRedemptions.grantId),
        walletOwnedPredicate(orgId, identity, posPackageGrants),
      ),
    )
    .innerJoin(
      posTickets,
      and(eq(posTickets.orgId, orgId), eq(posTickets.id, posPackageGrants.sourceTicketId)),
    )
    .where(
      and(
        eq(posPackageRedemptions.orgId, orgId),
        inArray(posPackageRedemptions.id, redemptionIds),
        isNull(posPackageRedemptions.reversedAt),
      ),
    )
    .for('update', { of: posPackageRedemptions });
  if (rows.length !== redemptionIds.length)
    throw new PosError('redemption not found or unavailable for this client', 'not_found');
  const owned = new Map<string, OwnedRedemption>();
  for (const row of rows) {
    requirePosCurrency(row.sourceCurrency);
    if (row.ticketId)
      throw new PosError(
        'session is already billed on another ticket',
        'redemption_already_billed',
      );
    owned.set(row.id, { id: row.id, grantId: row.grantId });
  }
  return owned;
}

/**
 * Back-link one drawn session to the line that billed it, inside the money tx.
 *
 * `where ticket_id is null` is the whole point: it is an atomic claim, so a
 * session can never carry two live ticket lines (spec §3.2, proposals §20).
 * `voidTicket` clears the stamp again, which is what makes a corrected re-ring
 * possible.
 */
async function stampRedemptionInTx(
  tx: CoreTx,
  orgId: string,
  args: {
    redemptionId: string;
    grantId: string;
    ticketId: string;
    ticketLineId: string;
  },
): Promise<void> {
  const claimed = await tx
    .update(posPackageRedemptions)
    .set({ ticketId: args.ticketId, ticketLineId: args.ticketLineId })
    .where(
      and(
        eq(posPackageRedemptions.orgId, orgId),
        eq(posPackageRedemptions.id, args.redemptionId),
        eq(posPackageRedemptions.grantId, args.grantId),
        isNull(posPackageRedemptions.reversedAt),
        isNull(posPackageRedemptions.ticketId),
      ),
    )
    .returning({ id: posPackageRedemptions.id });
  if (!claimed.length)
    throw new PosError('session is already billed on another ticket', 'redemption_already_billed');
}

/**
 * Spend stored value on this ticket, inside the money tx.
 *
 * The advisory lock is what makes the balance check real: two clerks charging
 * the same client's credit at once serialise on it, so the second one sees the
 * first one's negative row instead of both passing a stale balance.
 */
async function requireClientCredit(
  tx: CoreTx,
  orgId: string,
  args: {
    client: CanonicalWalletIdentity;
    amount: number;
    currency: string;
  },
  options: { walletAlreadyLocked?: boolean } = {},
): Promise<void> {
  if (!options.walletAlreadyLocked)
    await lockCanonicalWallet(tx, orgId, args.client, args.currency);
  const [row] = await tx
    .select({ balance: sql<string>`coalesce(sum(${posClientLedger.amount}), 0)` })
    .from(posClientLedger)
    .where(
      and(
        eq(posClientLedger.orgId, orgId),
        eq(posClientLedger.currency, args.currency),
        walletOwnedPredicate(orgId, args.client, posClientLedger),
      ),
    );
  const balance = storedMinorNumber(storedMoneyMinor(row?.balance ?? '0'));
  if (storedMoneyMinor(balance) < moneyMinor(args.amount))
    throw new PosError(
      `credit balance ${balance} does not cover ${args.amount}`,
      'insufficient_credit',
    );
}

async function validateCustomerAdmissionInTx(
  tx: CoreTx,
  orgId: string,
  input: SubmitTicketInput,
  settings: PosSettings,
  identity: CanonicalWalletIdentity | null,
): Promise<void> {
  if (settings.requireCustomer && !identity && !input.customerName)
    throw new PosError('customer required', 'customer_required');
  if (!REQ_KINDS.some((kind) => settings.requirements[kind] === 'required')) return;
  const [party] = identity?.partyId
    ? await tx
        .select({ docNumber: parties.docNumber, phone9: parties.phone9 })
        .from(parties)
        .where(and(eq(parties.orgId, orgId), eq(parties.id, identity.partyId)))
        .limit(1)
    : [];
  const [missing] = reqMissing(settings.requirements, {
    docNumber: party?.docNumber,
    phone: party?.phone9,
  });
  if (missing)
    throw new PosError(`this organization requires ${missing} on every ticket`, REQ_CODE[missing]);
}

/**
 * Submit a ticket: ticket, lines, payments, humanId, event and prospective
 * stock intent commit together. Stock posting remains post-commit and
 * fail-soft: a posting hiccup returns stockWarning and leaves durable recovery,
 * while a domain refusal retains its explicit retry policy.
 */
export async function submitTicket(
  ctx: CoreCtx,
  input: SubmitTicketInput,
): Promise<SubmitTicketResult> {
  // A repeated charge is looked up FIRST: its own commit (a settled plan, a
  // billed session, issued stock, a newer policy) would refuse it below.
  const clientTicketId = input.ticketId === undefined ? undefined : planOperationId(input.ticketId);
  if (clientTicketId) {
    if (!ctx.profileId)
      throw new PosError('Authenticated profile required.', 'operation_actor_required');
    const stored = await replayTicket(ctx, clientTicketId);
    if (stored) return replayedTicket(ctx, stored, input.actor);
  }
  const settings = await getPosSettings(ctx);

  if (input.paymentPolicyRevision !== settings.paymentPolicyRevision)
    throw new PosError('POS settings changed. Review the sale again.', 'pos_settings_changed');

  // Same exact admission rules as the assistant preview, before any writes.
  const { creditPaid } = validateTicketMoney(input, settings);
  // ---- packages / plans / credit: resolve + validate before any write ----
  const client: ClientRef = {
    partyId: input.partyId ?? null,
    crmContactId: input.crmContactId ?? null,
  };
  const hasClient = Boolean(client.partyId || client.crmContactId);
  const packages = await resolvePackageSpecs(ctx, [
    ...new Set(input.lines.map((l) => l.finProductId).filter((v): v is string => Boolean(v))),
  ]);
  // A grant belongs to somebody. Selling sessions to an anonymous walk-in
  // would mint credit nobody can ever redeem.
  if (packages.size && !hasClient)
    throw new PosError('a package sale needs an identified client', 'package_requires_customer');
  const expiryByProduct = new Map<string, string | null>();
  if (packages.size) {
    const today = grantToday((await getFinSettings(ctx)).timezone);
    for (const [productId, spec] of packages)
      expiryByProduct.set(productId, expiryFrom(today, spec.validityDays));
  }
  const planIds = [
    ...new Set(input.lines.flatMap((line) => (line.planId ? [line.planId.toLowerCase()] : []))),
  ];
  await assertPlansUsable(ctx, planIds);
  await assertRedemptionsUsable(ctx, [
    ...new Set(input.lines.map((l) => l.redemptionId).filter((v): v is string => Boolean(v))),
  ]);
  if (creditPaid > 0 && !hasClient)
    throw new PosError('paying with credit needs an identified client', 'client_required');

  // ---- stock preflight (F-partial-stock-shortfall): check BEFORE payment is
  // taken, not after commit. A short line used to be discovered post-commit
  // and dropped the WHOLE stock entry (every in-stock line lost, void had
  // nothing to restore). Refuse up front unless the caller (route-enforced
  // 'pos'/'manage') explicitly opts into selling below available stock —
  // this is a SNAPSHOT read purely to decide refuse-vs-proceed; postTicketStock
  // (post-commit) re-checks fresh right before it actually issues, so a line
  // that only goes short in the race window between here and there (or under
  // an override) leaves with what is available there, and the rest is flagged. ----
  if (await isModuleEnabled(ctx, 'stock')) {
    const candidateWarehouseId = await resolveDefaultWarehouse(ctx);
    if (candidateWarehouseId) {
      const candidateIssueLines = await resolveIssueLines(
        ctx,
        input.lines as unknown as PosTicketLine[],
      );
      const stockShortfalls = await checkStockShortfalls(
        ctx,
        candidateIssueLines,
        candidateWarehouseId,
      );
      if (stockShortfalls.length && !input.allowNegativeStock) {
        const detail = stockShortfalls
          .map(
            (s) =>
              `${s.itemName} (${s.itemCode}): requested ${s.requested}, available ${s.available}`,
          )
          .join('; ');
        throw new PosError(`insufficient stock: ${detail}`, 'insufficient_stock', stockShortfalls);
      }
    }
  }

  // ---- money tx ----
  const ticket = await withOrgCore(ctx, async (tx) => {
    // A sale waiting on a closing shift fails after 5 s instead of stalling the pooled connection.
    await tx.execute(sql`set local lock_timeout = '5s'`);
    const serviceChangeGuard = input.lines.some((line) => line.bookingServiceChange)
      ? await lockStockWrite(tx, ctx).catch(refuseStockBusy)
      : null;
    const lockedSettings = await getPosSettingsInTx(tx, ctx.tenantId);
    if (input.paymentPolicyRevision !== lockedSettings.paymentPolicyRevision)
      throw new PosError('POS settings changed. Review the sale again.', 'pos_settings_changed');
    const lockedMoney = validateTicketMoney(input, lockedSettings);
    const canonicalClient = hasClient
      ? await resolveWalletIdentity(tx, ctx.tenantId, client)
      : null;
    const redemptionIds = [
      ...new Set(
        input.lines.map((line) => line.redemptionId).filter((id): id is string => Boolean(id)),
      ),
    ];
    const walletMutation =
      lockedMoney.creditPaid > 0 ||
      planIds.length > 0 ||
      redemptionIds.length > 0 ||
      packages.size > 0;
    if (canonicalClient && walletMutation)
      await lockCanonicalWallet(tx, ctx.tenantId, canonicalClient, lockedSettings.currency);
    // The first same-wallet checkout can commit while its retry waits for the
    // wallet lock. Replay that receipt before re-checking the new balance.
    if (clientTicketId && planIds.length && (await loadTicketRowInTx(tx, ctx, clientTicketId)))
      return null;
    const planPayments = new Map<string, bigint>();
    for (const [index, line] of input.lines.entries()) {
      if (!line.planId) continue;
      const planId = line.planId.toLowerCase();
      const total = moneyMinor(lockedMoney.lineTotals[index]);
      planPayments.set(planId, (planPayments.get(planId) ?? 0n) + total);
    }
    const settledPlanIds = await assertPlansUsableInTx(
      tx,
      ctx.tenantId,
      planPayments,
      input.lines,
      canonicalClient,
      lockedSettings.currency,
    );
    const ownedRedemptions = await assertRedemptionsUsableInTx(
      tx,
      ctx.tenantId,
      redemptionIds,
      canonicalClient,
    );
    await validateCustomerAdmissionInTx(tx, ctx.tenantId, input, lockedSettings, canonicalClient);
    // Spec 133: every appointment a line claims is this client's, alive, and not charged elsewhere.
    // TODO(handoff): Reconcile a counter-drawn session with a separate session drawn at booking.
    // See meta proposals/2026-12-06-pos-existing-appointment-followups.md (G4).
    await assertLineBookingsInTx(
      tx,
      ctx.tenantId,
      input.lines,
      canonicalClient ?? { partyId: null, crmContactId: null },
    );
    if (serviceChangeGuard)
      await applyCheckoutBookingServiceChangesInTx(
        tx,
        ctx,
        serviceChangeGuard,
        input.lines,
        canonicalClient ?? { partyId: null, crmContactId: null },
        input.actor,
      );
    if (lockedMoney.creditPaid > 0)
      await requireClientCredit(
        tx,
        ctx.tenantId,
        {
          client: canonicalClient!,
          amount: lockedMoney.creditPaid,
          currency: lockedSettings.currency,
        },
        { walletAlreadyLocked: true },
      );
    const ticketId = clientTicketId ?? randomUUID();
    if (packages.size) await lockGrantSources(tx, ctx.tenantId, [ticketId]);
    // FOR SHARE: a close waits for this sale, or this sale sees the shift closed.
    const open = await lockedOpenShiftInTx(tx, ctx.tenantId, input.actor.id, lockedSettings);
    if (!open) throw new PosError('open a shift first', 'no_open_shift');

    const humanId = await nextSerialId(tx, ctx.tenantId, 'POS-.YYYY.-', new Date());
    const [row] = await tx
      .insert(posTickets)
      .values({
        id: ticketId,
        orgId: ctx.tenantId,
        humanId,
        shiftId: open.id,
        partyId: canonicalClient?.partyId ?? null,
        crmContactId: canonicalClient?.crmContactId ?? null,
        customerName: input.customerName ?? null,
        status: 'submitted',
        subtotal: minorToDecimal(moneyMinor(lockedMoney.subtotal)),
        discount: minorToDecimal(moneyMinor(lockedMoney.discount)),
        total: minorToDecimal(moneyMinor(lockedMoney.total)),
        currency: lockedSettings.currency,
        note: input.note ?? null,
        createdBy: input.actor.id,
      })
      .returning();

    const insertedLines = await tx
      .insert(posTicketLines)
      .values(
        input.lines.map((l, i) => ({
          orgId: ctx.tenantId,
          ticketId: row.id,
          kind: l.kind,
          finProductId: l.finProductId ?? null,
          bookingId: l.bookingId ?? null,
          description: l.description,
          qty: String(l.qty),
          unitPrice: String(l.unitPrice),
          discount: minorToDecimal(moneyMinor(l.discount ?? 0, { exact: true })),
          total: minorToDecimal(moneyMinor(lockedMoney.lineTotals[i])),
          lineNo: i,
          planId: l.planId ?? null,
          redemptionId: l.redemptionId ?? null,
        })),
      )
      // Keyed back by lineNo, not by array position — RETURNING order is not a
      // contract, lineNo is.
      .returning({ id: posTicketLines.id, lineNo: posTicketLines.lineNo });
    const lineIdByNo = new Map(insertedLines.map((r) => [r.lineNo, r.id]));
    if (settledPlanIds.length) {
      await tx
        .update(posPaymentPlans)
        .set({ status: 'settled', settledAt: new Date() })
        .where(
          and(eq(posPaymentPlans.orgId, ctx.tenantId), inArray(posPaymentPlans.id, settledPlanIds)),
        );
    }

    // Back-link every drawn session to the line that bills it, in THIS
    // transaction — the atomic claim that stops one session being billed twice.
    for (const [i, l] of input.lines.entries()) {
      if (!l.redemptionId) continue;
      const lineId = lineIdByNo.get(i);
      if (!lineId) throw new PosError('ticket line was not persisted', 'line_insert_failed');
      const owned = ownedRedemptions.get(l.redemptionId);
      if (!owned) throw new PosError('redemption is unavailable for this client', 'not_found');
      await stampRedemptionInTx(tx, ctx.tenantId, {
        redemptionId: l.redemptionId,
        grantId: owned.grantId,
        ticketId: row.id,
        ticketLineId: lineId,
      });
    }

    // Bundle explosion: every package line mints one grant per child edge,
    // inside THIS transaction, so sessions commit with the money (spec §3.1).
    for (const [i, l] of input.lines.entries()) {
      const spec = l.finProductId ? packages.get(l.finProductId) : undefined;
      if (!spec) continue;
      const lineId = lineIdByNo.get(i);
      if (!lineId) throw new PosError('ticket line was not persisted', 'line_insert_failed');
      await createGrantsForTicketLine(tx, ctx.tenantId, {
        line: {
          ticketId: row.id,
          lineId,
          packageProductId: l.finProductId as string,
          qty: l.qty,
          total: lockedMoney.lineTotals[i],
        },
        edges: spec.edges,
        client: canonicalClient!,
        expiresAt: expiryByProduct.get(l.finProductId as string) ?? null,
      });
    }

    if (lockedMoney.payments.length) {
      await tx.insert(posPayments).values(
        lockedMoney.payments.map((p) => ({
          orgId: ctx.tenantId,
          ticketId: row.id,
          shiftId: open.id,
          method: p.method,
          amount: minorToDecimal(moneyMinor(p.amount)),
          tendered: p.tendered == null ? null : minorToDecimal(moneyMinor(p.tendered)),
          metadata: p.paidWithCredit ? { paidWithCredit: true } : {},
        })),
      );
    }

    // Stored value is another tender. Its wallet lock and balance check ran
    // before ticket/grant row locks; this append uses that same owned lock.
    if (lockedMoney.creditPaid > 0) {
      await addLedgerEntryInTx(
        tx,
        ctx.tenantId,
        {
          client: canonicalClient!,
          kind: 'redemption',
          amount: -lockedMoney.creditPaid,
          currency: lockedSettings.currency,
          ticketId: row.id,
          note: humanId,
          actor: input.actor,
        },
        { identity: canonicalClient!, walletAlreadyLocked: true },
      );
    }

    // ponytail: HubEvent's union lives in $server/events/emit.ts, a shared
    // file out of this task's two-file commit scope — cast rather than add
    // the 'pos.ticket_submitted' variant there.
    await emitHubEvent(tx, {
      type: 'pos.ticket_submitted',
      orgId: ctx.tenantId,
      ticketId: row.id,
      total: minorToDecimal(moneyMinor(lockedMoney.total)),
    } as unknown as Parameters<typeof emitHubEvent>[1]);
    await admitStockWorkInTx(
      tx,
      ctx,
      { source: 'pos', sourceId: row.id },
      {
        kind: 'pos_post',
        actorId: input.actor.id ?? ctx.profileId ?? null,
      },
    );
    return row;
  }).catch((e: unknown) => {
    // Unique violation on the client id: a concurrent first attempt won.
    if (clientTicketId && isUniqueViolation(e)) return null;
    throw e;
  });
  if (!ticket) {
    const winner = clientTicketId ? await replayTicket(ctx, clientTicketId) : null;
    if (!winner) throw new PosError('ticket id is already taken', 'operation_conflict');
    return replayedTicket(ctx, winner, input.actor);
  }

  // SUNAT emission no longer fires per sale: the shift close is the commit
  // point (spec 2026-10-15 T2, `closeShift` → `emitShiftTickets`), which is
  // what lets an open shift's tickets take quick corrections. A customer who
  // needs the comprobante now gets it through `emitTicketNow`.
  return { ticket, stockWarning: await afterTicketCommit(ctx, ticket.id, input.actor) };
}

interface SubmitTicketResult {
  ticket: PosTicket;
  stockWarning: StockWarning | null;
  /** The client id already named a committed ticket; nothing new was written. */
  replayed?: true;
}

/** This profile's ticket under that id, or null; another profile's is a conflict. */
async function replayTicket(ctx: CoreCtx, ticketId: string): Promise<PosTicket | null> {
  const ticket = await loadTicketRow(ctx, ticketId);
  if (!ticket) return null;
  if (ticket.createdBy !== ctx.profileId)
    throw new PosError('ticket id belongs to another sale', 'operation_conflict');
  return ticket;
}

/** A replay re-runs only the idempotent post-commit steps, never the money. */
async function replayedTicket(
  ctx: CoreCtx,
  ticket: PosTicket,
  actor: Actor,
): Promise<SubmitTicketResult> {
  // A ticket voided since its first answer comes back as it is now: void.
  if (ticket.status === 'void') return { ticket, stockWarning: null, replayed: true };
  // Older checkouts could commit money before marking an installment plan settled.
  // Keep their replay recovery while new checkouts settle in the money transaction.
  const lines = await withOrgCore(ctx, (tx) =>
    tx
      .select({ planId: posTicketLines.planId })
      .from(posTicketLines)
      .where(and(eq(posTicketLines.orgId, ctx.tenantId), eq(posTicketLines.ticketId, ticket.id))),
  );
  const planIds = [...new Set(lines.flatMap((line) => (line.planId ? [line.planId] : [])))];
  const stockWarning = await afterTicketCommit(ctx, ticket.id, actor, planIds);
  return { ticket, stockWarning, replayed: true };
}

async function afterTicketCommit(
  ctx: CoreCtx,
  ticketId: string,
  actor: Actor,
  replayedPlanIds: string[] = [],
): Promise<StockWarning | null> {
  // ---- POST-COMMIT stock, fail-soft ----
  let stockWarning: StockWarning | null = null;
  try {
    if (await isModuleEnabled(ctx, 'stock')) {
      const posted = await postTicketStock(ctx, ticketId, actor);
      stockWarning = posted.stockWarning;
    }
  } catch (e) {
    console.error('[pos] post-commit stock failed', ticketId, e);
    stockWarning = {
      code: 'stock_post_failed',
      message: e instanceof Error ? e.message : String(e),
    };
  }

  for (const planId of replayedPlanIds) {
    try {
      await settlePlanIfPaid(ctx, planId);
    } catch (e) {
      console.error('[pos] plan settle failed', planId, e);
    }
  }
  return stockWarning;
}

/**
 * What a void has to undo on the package side: the sessions this ticket drew,
 * and the grants it minted.
 *
 * A grant may only be cancelled while nothing has been drawn from it ELSEWHERE
 * — a redemption belonging to this same ticket doesn't count, because the void
 * hands it back in the same breath. Anything else is 409 `package_in_use`
 * (spec §3.6): the client must never silently lose a session they already took.
 */
async function packageReversalPlan(
  tx: CoreTx,
  orgId: string,
  ticketId: string,
): Promise<{ redemptionIds: string[]; stampedIds: string[]; grantIds: string[] }> {
  // Every redemption this ticket touched — the ones it DREW at the till
  // (no booking) and the ones it merely BILLED for an existing appointment.
  const redemptions = await tx
    .select({
      id: posPackageRedemptions.id,
      bookingId: posPackageRedemptions.bookingId,
      reversedAt: posPackageRedemptions.reversedAt,
    })
    .from(posPackageRedemptions)
    .where(
      and(eq(posPackageRedemptions.orgId, orgId), eq(posPackageRedemptions.ticketId, ticketId)),
    );
  // Only a session this ticket itself drew goes back on the void. One drawn at
  // BOOKING time stays drawn — the appointment still stands; the void only
  // un-bills it (the stamp is cleared below), so it can be rung up again.
  const reverseIds = redemptions.filter((r) => !r.bookingId && !r.reversedAt).map((r) => r.id);
  // `redeemSessionInTx` takes the same row lock before it counts and inserts, so from here no
  // session can be drawn until the void ends: the check below is decisive.
  const grants = await tx
    .select({ id: posPackageGrants.id, unitValue: posPackageGrants.unitValue })
    .from(posPackageGrants)
    .where(
      and(
        eq(posPackageGrants.orgId, orgId),
        eq(posPackageGrants.sourceTicketId, ticketId),
        ne(posPackageGrants.status, 'cancelled'),
      ),
    )
    .orderBy(posPackageGrants.id)
    .for('update');
  const grantIds = grants.map((g) => {
    storedMinorNumber(storedMoneyMinor(g.unitValue, true));
    return g.id;
  });
  if (grantIds.length) {
    const live = await tx
      .select({ id: posPackageRedemptions.id })
      .from(posPackageRedemptions)
      .where(
        and(
          eq(posPackageRedemptions.orgId, orgId),
          inArray(posPackageRedemptions.grantId, grantIds),
          isNull(posPackageRedemptions.reversedAt),
          // "Live ELSEWHERE" = not one of the sessions this void hands back.
          ...(reverseIds.length ? [notInArray(posPackageRedemptions.id, reverseIds)] : []),
        ),
      )
      .limit(1);
    if (live.length)
      throw new PosError('a session of this package is already booked', 'package_in_use');
  }
  return { redemptionIds: reverseIds, stampedIds: redemptions.map((r) => r.id), grantIds };
}

export type VoidRefund = 'cash' | 'credit' | 'none';

/**
 * The stock half of a void, inside its transaction: cancel the issue the sale names and any other one
 * still posted for it. A refusal (thrown before a write) becomes the warning; anything else undoes all.
 */
async function returnSaleStockInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  guard: StockWriteGuard,
  ticketId: string,
  stampedId: string | null,
  actor: Actor,
): Promise<StockWarning | null> {
  const live = await findEntryBySourceInTx(tx, ctx, 'pos', ticketId);
  const ids = new Set([
    ...(stampedId ? [stampedId] : []),
    ...(live?.status === 'submitted' ? [live.id] : []),
  ]);
  let warning: StockWarning | null = null;
  for (const entryId of ids) {
    try {
      await cancelEntryInTx(tx, ctx, guard, entryId, actor, { checkRecordLock: true });
      await recordAuditInTx(tx, ctx, {
        refType: 'stk_entry',
        refId: entryId,
        op: 'workflow',
        changes: [{ field: 'status', label: 'Cancel', old: 'submitted', new: 'cancelled' }],
        actor,
      });
    } catch (e) {
      if (!(e instanceof StockError)) throw e;
      // Already cancelled by hand: that is the reversal we wanted, not a failure to warn about.
      const [entry] =
        e.code === 'not_submitted'
          ? await tx
              .select({ status: stkEntries.status })
              .from(stkEntries)
              .where(and(eq(stkEntries.id, entryId), eq(stkEntries.orgId, ctx.tenantId)))
          : [];
      if (entry?.status !== 'cancelled')
        warning = { code: 'void_stock_failed', message: e.message };
    }
  }
  return warning;
}

/**
 * Void guard order: not_found → already_void → reconciled (invoice already
 * points at this ticket) → no_party (credit refund on an anonymous ticket) →
 * no_open_shift (cash refund, the actor has no open shift) → package_in_use →
 * in one transaction: cancel the stock entry of the sale (a StockError degrades
 * to a stored void_stock_failed warning but the void PROCEEDS) + reverse
 * redemptions + cancel grants + write opposing ledger rows + write the refund +
 * mark void + close its stock work. So stock never comes back for a sale that
 * stays charged, or the other way round, without that warning. The month and the
 * invoice are checked again under the locks. The ticket's own shift may already
 * be closed (spec 2026-10-13 I5); the refund says where the money went (I4):
 * `cash` (default, the till handed it back) → one negative `pos_payments` row per original
 * method in the ACTOR's open shift; `credit` → a `pos_client_ledger` refund
 * row for the ticket's party; `none` → nothing. `neverArrived` names payments
 * that never came in: they are marked (`pos/never-arrived.ts`), stop counting
 * everywhere, and `refund` then covers only the rest.
 * `assertVoidAllowedInTx` adds the refusals about a real tax document, the payments the
 * person saw, and the organization's day limit. `purpose`
 * says what the void is for (`VOID_PURPOSES`); `voidScopeInTx` decides if the limit applies.
 * With `appointment`, linked live appointments of the selected visit are cancelled in the
 * same transaction. A proved missed visit stays missed.
 */
export async function voidTicket(
  ctx: CoreCtx,
  id: string,
  actor: Actor,
  opts: {
    refund?: VoidRefund;
    neverArrived?: string[];
    reason?: string;
    paymentsRevision?: string;
    purpose?: VoidPurpose;
    bookingId?: string | null;
    preserveMissedVisit?: boolean;
  } = {},
): Promise<PosTicket> {
  const refund = opts.refund ?? 'cash';
  const neverArrived = opts.neverArrived ?? [];
  const purpose = opts.purpose ?? 'till';
  const voidReason = checkedVoidReason(opts.reason, purpose === 'page');
  const ticket = await loadTicketRow(ctx, id);
  if (!ticket) throw new PosError('ticket not found', 'not_found');
  id = ticket.id; // the stored spelling: stock work and stock entries compare it as text
  if (ticket.status === 'void') throw new PosError('ticket already void', 'already_void');
  const periodClosed = () => new PosError('Periodo cerrado por contabilidad', 'period_locked');
  const reconciled = () => new PosError('ticket is reconciled to an invoice', 'reconciled');
  // Same guard order as `assertTicketMutable` (T4): the accountant's lock
  // outranks every other refusal but "already void".
  if (await withOrgCore(ctx, (tx) => isTicketPeriodLocked(tx, ctx.tenantId, ticket.submittedAt)))
    throw periodClosed();
  if (ticket.invoiceProviderRef) throw reconciled();
  // Loaded on use: the scheduling service imports this one.
  const scheduling =
    purpose === 'appointment' ? await import('./scheduling-bookings.service') : null;
  const missedVoid = purpose === 'appointment' && opts.preserveMissedVisit === true;
  const assertAllowed = async (tx: CoreTx) => {
    if (missedVoid) await assertMissedVisitVoidInTx(tx, ctx.tenantId, id, opts.bookingId, false);
    const visit =
      !missedVoid && scheduling && opts.bookingId
        ? await scheduling.visitMembers(ctx, opts.bookingId, tx)
        : null;
    const visitIds =
      visit && opts.bookingId ? [opts.bookingId, ...visit.members.map((member) => member.id)] : [];
    const scope = missedVoid
      ? { outsideLimit: true, cancelIds: [] }
      : await voidScopeInTx(tx, ctx.tenantId, id, purpose, visitIds);
    await assertVoidAllowedInTx(
      tx,
      ctx.tenantId,
      { id, submittedAt: ticket.submittedAt },
      {
        // A request always names its purpose, so it cannot leave the payments out.
        paymentsRevision: opts.purpose ? (opts.paymentsRevision ?? '') : opts.paymentsRevision,
        outsideLimit: scope.outsideLimit,
      },
    );
    return scope.cancelIds;
  };
  // Here for the order only: what the dialog says up front comes before the client and the till.
  await withOrgCore(ctx, assertAllowed);
  if (refund === 'credit' && !ticket.partyId)
    throw new PosError('ticket has no party to credit', 'no_party');

  // FOR SHARE conflicts with the close's lock, so the refund cannot land on a
  // shift that closes underneath it. The preflight takes it too, harmlessly.
  const refundShift = (tx: CoreTx) =>
    tx
      .select({ id: posShifts.id })
      .from(posShifts)
      .where(openShiftOf(ctx.tenantId, actor.id))
      .limit(1)
      .for('share');
  const noOpenShift = () => new PosError('no open shift for the refund', 'no_open_shift');
  // Preflight only: the void transaction re-reads it.
  // In `auto` mode (spec 148) the void transaction opens the shift instead.
  let shiftSettings: { shiftMode: 'manual' | 'auto'; methods: PosSettings['methods'] } = {
    shiftMode: 'manual',
    methods: [],
  };
  // shortcut: settings are read only when no shift is open (a normal void costs
  // nothing extra), so a cash refund just after midnight still lands in yesterday's
  // auto shift until the hourly close — read them always if refunds ever matter there.
  if (refund === 'cash' && !(await withOrgCore(ctx, refundShift)).length) {
    shiftSettings = await getPosSettings(ctx);
    if (shiftSettings.shiftMode !== 'auto') throw noOpenShift();
  }

  await withOrgCore(ctx, async (tx) => {
    // Reject corrupt historical money early; the void transaction validates again.
    const ledger = await tx
      .select({ amount: posClientLedger.amount, currency: posClientLedger.currency })
      .from(posClientLedger)
      .where(and(eq(posClientLedger.orgId, ctx.tenantId), eq(posClientLedger.ticketId, id)));
    ledger.forEach(checkedLedger);
    const lines = await tx
      .select()
      .from(posTicketLines)
      .where(and(eq(posTicketLines.orgId, ctx.tenantId), eq(posTicketLines.ticketId, id)));
    lines.forEach(checkedTicketLine);
    const payments = await tx
      .select()
      .from(posPayments)
      .where(and(eq(posPayments.orgId, ctx.tenantId), eq(posPayments.ticketId, id)));
    payments.forEach(checkedPayment);
    await assertCanMarkNeverArrived(tx, ctx.tenantId, payments, neverArrived);
  });

  const reason = `void of ${ticket.humanId}`;
  const refundClient = { partyId: ticket.partyId, crmContactId: ticket.crmContactId };
  const { voided, stockWarning, cancelIds } = await withOrgCore(ctx, async (tx) => {
    // Lock order: stock gate → ticket FOR UPDATE → refund shift FOR SHARE → identity → packages → wallets.
    // The gate comes first, as in the stock job, and before the limit: a void waits for stock as before.
    const guard = await lockStockWrite(tx, ctx);
    await tx.execute(sql`SET LOCAL lock_timeout = '5s'`);
    // The decisive "already void" check: a concurrent void waits here and then
    // sees the winner's committed status, before writing anything.
    const [locked] = await tx
      .select({
        status: posTickets.status,
        stockEntryId: posTickets.stockEntryId,
        invoiceProviderRef: posTickets.invoiceProviderRef,
        periodLocked: periodLockExists(ctx.tenantId, posTickets.submittedAt),
      })
      .from(posTickets)
      .where(and(eq(posTickets.id, id), eq(posTickets.orgId, ctx.tenantId)))
      .for('update');
    if (locked?.status !== 'submitted') throw new PosError('ticket already void', 'already_void');
    // Again, now that nothing can change: the month may have closed, or the invoice arrived, while this waited.
    if (locked.periodLocked) throw periodClosed();
    if (locked.invoiceProviderRef) throw reconciled();
    const cancelIds = await assertAllowed(tx);
    const shift =
      refund === 'cash'
        ? await lockedOpenShiftInTx(tx, ctx.tenantId, actor.id, shiftSettings)
        : undefined;
    if (refund === 'cash' && !shift) throw noOpenShift();
    // A contact-only historical row follows the current active bridge for
    // wallet ownership. Freeze that bridge before deriving any wallet key, then
    // acquire the complete sorted wallet-lock set before writing a reversal.
    // Before the packages, as when an appointment draws a session.
    await lockPosIdentityShared(tx, ctx.tenantId);
    const reversal = await packageReversalPlan(tx, ctx.tenantId, id);
    const stockWarning = await returnSaleStockInTx(tx, ctx, guard, id, locked.stockEntryId, actor);
    const ledgerRows = await tx
      .select()
      .from(posClientLedger)
      .where(and(eq(posClientLedger.orgId, ctx.tenantId), eq(posClientLedger.ticketId, id)));
    // Refund what is stored now, under the ticket lock — not the preflight read.
    const payments = await tx
      .select()
      .from(posPayments)
      .where(and(eq(posPayments.orgId, ctx.tenantId), eq(posPayments.ticketId, id)));
    payments.forEach(checkedPayment);
    const walletLocks = new Map<string, { clientKey: string; currency: string }>();
    for (const entry of ledgerRows) {
      checkedLedger(entry);
      const owner = await resolvePersistedWalletLockOwner(
        tx,
        ctx.tenantId,
        { partyId: entry.partyId, crmContactId: entry.crmContactId },
        { lock: false },
      );
      walletLocks.set(`${owner.clientKey}\0${entry.currency}`, {
        ...owner,
        currency: entry.currency,
      });
    }
    if (refund === 'credit') {
      const owner = await resolvePersistedWalletLockOwner(tx, ctx.tenantId, refundClient, {
        lock: false,
      });
      walletLocks.set(`${owner.clientKey}\0${ticket.currency}`, {
        ...owner,
        currency: ticket.currency,
      });
    }
    for (const owned of [...walletLocks.values()].sort((a, b) => {
      const left = `${a.clientKey}\0${a.currency}`;
      const right = `${b.clientKey}\0${b.currency}`;
      return left < right ? -1 : left > right ? 1 : 0;
    }))
      await lockCanonicalWallet(tx, ctx.tenantId, owned, owned.currency);

    // After the wallets: this locks the till of each payment, and a sale paid with credit
    // locks its wallet before a till.
    const arrived = await markNeverArrivedInTx(tx, ctx, id, payments, {
      paymentIds: neverArrived,
      reason: opts.reason,
      actor,
    });

    for (const redemptionId of reversal.redemptionIds)
      await reverseRedemptionInTx(tx, ctx.tenantId, redemptionId, { reason, actor });
    // Un-bill: the sessions this ticket charged for are free to be rung up on a
    // corrected ticket. Without this a void would strand them as "already
    // billed" forever (`redemption_already_billed`).
    if (reversal.stampedIds.length) {
      await tx
        .update(posPackageRedemptions)
        .set({ ticketId: null, ticketLineId: null })
        .where(
          and(
            eq(posPackageRedemptions.orgId, ctx.tenantId),
            inArray(posPackageRedemptions.id, reversal.stampedIds),
          ),
        );
    }
    if (reversal.grantIds.length) {
      await tx
        .update(posPackageGrants)
        .set({ status: 'cancelled', cancelledAt: new Date(), cancelledBy: actor.id })
        .where(
          and(
            eq(posPackageGrants.orgId, ctx.tenantId),
            inArray(posPackageGrants.id, reversal.grantIds),
          ),
        );
    }
    // The ledger is append-only, so unwinding stored value is an opposing row,
    // never an edit. `metadata.voidOf` keeps it idempotent if this ever runs
    // twice (it cannot: the locked `already_void` re-check above guards it).
    for (const entry of ledgerRows) {
      if ((entry.metadata as Record<string, unknown> | null)?.voidOf) continue;
      checkedLedger(entry);
      const amount = round2(-toAmount(entry.amount));
      if (!amount) continue;
      await addLedgerEntryInTx(
        tx,
        ctx.tenantId,
        {
          client: { partyId: entry.partyId, crmContactId: entry.crmContactId },
          kind: 'adjustment',
          amount,
          currency: entry.currency,
          ticketId: id,
          planId: entry.planId,
          bookingId: entry.bookingId,
          note: reason,
          metadata: { voidOf: entry.id },
          actor,
        },
        { preservePersistedIdentity: true, walletAlreadyLocked: true },
      );
    }
    // The refund (I4). `metadata.voidOf === id` marks both forms as already
    // written, so a re-run never refunds twice.
    const original = arrived.filter((p) => !(p.metadata as Record<string, unknown> | null)?.voidOf);
    const refunded =
      original.length !== arrived.length ||
      ledgerRows.some((e) => (e.metadata as Record<string, unknown> | null)?.voidOf === id);
    if (refund === 'cash' && !refunded) {
      const byMethod = new Map<string, bigint>();
      for (const p of original)
        byMethod.set(p.method, (byMethod.get(p.method) ?? 0n) + storedMoneyMinor(p.amount));
      const rows = [...byMethod]
        .filter(([, sum]) => sum !== 0n)
        .map(([method, sum]) => ({
          orgId: ctx.tenantId,
          ticketId: id,
          shiftId: shift!.id,
          method,
          amount: minorToDecimal(-sum),
          metadata: { kind: 'refund', voidOf: id },
        }));
      if (rows.length) await tx.insert(posPayments).values(rows);
    }
    // Only money from outside becomes new credit: the ledger reversal above already
    // gave back the credit this sale spent.
    if (refund === 'credit' && !refunded) {
      const { methods } = await getPosSettingsInTx(tx, ctx.tenantId, { lock: false });
      const spent = ledgerRows
        .filter((e) => e.kind === 'redemption')
        .reduce((sum, e) => sum - storedMoneyMinor(e.amount), 0n);
      const total = outsideMoneyMinor(payments, original, spent, methods);
      if (total > 0n)
        await addLedgerEntryInTx(
          tx,
          ctx.tenantId,
          {
            client: refundClient,
            kind: 'refund',
            amount: storedMinorNumber(total),
            currency: ticket.currency,
            ticketId: id,
            note: reason,
            metadata: { voidOf: id },
            actor,
          },
          { preservePersistedIdentity: true, walletAlreadyLocked: true },
        );
    }
    const updated = await tx
      .update(posTickets)
      .set({
        status: 'void',
        voidedAt: new Date(),
        voidedBy: actor.id,
        // Null clears an earlier shortage: nothing is missing from a sale that was undone.
        stockWarning,
        ...(voidReason || scheduling || purpose === 'recharge'
          ? {
              metadata: sql`coalesce(${posTickets.metadata}, '{}'::jsonb) || jsonb_strip_nulls(jsonb_build_object('voidReason', ${voidReason || null}::text, 'voidPurpose', ${scheduling || purpose === 'recharge' ? purpose : null}::text))`,
            }
          : {}),
      })
      .where(
        and(
          eq(posTickets.id, id),
          eq(posTickets.orgId, ctx.tenantId),
          eq(posTickets.status, 'submitted'),
        ),
      )
      .returning();
    if (!updated.length) throw new PosError('ticket already void', 'already_void');
    await closeVoidedSaleStockWorkInTx(tx, ctx, id);
    // Un-paying an instalment reopens a settled plan (plan rows lock last).
    const planLines = await tx
      .select({ planId: posTicketLines.planId })
      .from(posTicketLines)
      .where(and(eq(posTicketLines.orgId, ctx.tenantId), eq(posTicketLines.ticketId, id)));
    await reopenPlansIfUnpaidInTx(
      tx,
      ctx.tenantId,
      planLines.flatMap((l) => (l.planId ? [l.planId] : [])),
    );
    // Last, when the sale is void: its own lines keep their link to the appointment.
    // Other paid lines return to the tray. Record what this cancellation detached so
    // a later request from the same visit can still prove what the other sale charged.
    const followups: Record<string, string[]> = {};
    for (const bookingId of cancelIds) {
      const detached = await scheduling!.setBookingStatusInTx(tx, ctx, bookingId, 'cancelled', {
        reason,
        actor,
      });
      if (detached.length) followups[bookingId] = detached.map((line) => line.id);
    }
    if (Object.keys(followups).length) {
      await tx
        .update(posTickets)
        .set({
          metadata: sql`coalesce(${posTickets.metadata}, '{}'::jsonb) || jsonb_build_object('voidAppointmentFollowups', ${JSON.stringify(followups)}::text::jsonb)`,
        })
        .where(and(eq(posTickets.id, id), eq(posTickets.orgId, ctx.tenantId)));
    }
    if (missedVoid) await assertMissedVisitVoidInTx(tx, ctx.tenantId, id, opts.bookingId, true);
    return { voided: updated[0]!, stockWarning, cancelIds };
  });
  // Spec 133: only a reversed movement hands supplies back to the appointments it carried.
  // TODO(handoff): this runs after the commit and a failure is only logged, so the appointment stays
  // without its reservation. See minion-meta proposals/2026-12-25-hub-void-appointment-supplies.md.
  if (!stockWarning) {
    try {
      const cleared = await withOrgCore(ctx, (tx) => clearSaleMarksInTx(tx, ctx.tenantId, id));
      if (cleared.length) await restoreAfterSaleVoid(ctx, cleared, actor);
    } catch (e) {
      console.error('[pos] restoring appointment consumption after void failed (void stands)', e);
    }
  }
  // As in `setBookingStatus`: the durable stock work of the cancellation retries a lost release.
  for (const bookingId of cancelIds)
    await releaseAccruals(ctx, 'booking', bookingId).catch((e) =>
      console.error('[pos] releasing the supplies of a cancelled appointment failed', e),
    );
  return voided;
}

/**
 * Correct how a ticket was paid — amount untouched, method only (spec
 * 2026-10-15-hub-pos-shift-scoped-edits-and-emission-on-close S1).
 *
 * Open selling shift: the payment row is rewritten in place and the open
 * shift's live recompute follows. Closed selling shift: the closed shift is
 * never touched (its counted snapshot stays true); instead a zero-net pair
 * (`-X` old method, `+X` new method, `metadata.correctionOf`) lands on the
 * ACTOR's open shift, the same rule a void's refund rows follow. Either way one
 * `doc_audit_log` row carries actor, reason and the delta (I3).
 */
export async function changePaymentMethod(
  ctx: CoreCtx,
  ticketId: string,
  paymentId: string,
  input: {
    method: string;
    reason: string;
    actor: Actor;
    /** The route's `pos:manage` answer — a closed-shift correction needs it. */
    canCorrectClosed: boolean;
  },
): Promise<{ path: 'open' | 'closed' }> {
  // A change rewrites the method only: the client's credit would not move with it.
  const storeCredit = () =>
    new PosError(
      'a payment cannot be changed to or from store credit: void the sale and charge it again',
      'store_credit_change',
    );
  const reason = input.reason.trim();
  if (!reason) throw new PosError('a reason is required', 'invalid_method');

  return withOrgCore(ctx, async (tx) => {
    await tx.execute(sql`set local lock_timeout = '5s'`);
    // Settings before the ticket, as in a sale: what a method means cannot change under this.
    const settings = await getPosSettingsInTx(tx, ctx.tenantId);
    requirePosCurrency(settings.currency);
    const target = settings.methods.find((method) => method.id === input.method && method.enabled);
    if (!target) throw new PosError('unknown or disabled payment method', 'invalid_method');
    if (target.drawsOnCredit !== false) throw storeCredit();
    const [ticket] = await tx
      .select()
      .from(posTickets)
      .where(and(eq(posTickets.id, ticketId), eq(posTickets.orgId, ctx.tenantId)))
      .limit(1)
      .for('update');
    if (!ticket) throw new PosError('ticket not found', 'not_found');
    const [payment] = await tx
      .select()
      .from(posPayments)
      .where(
        and(
          eq(posPayments.id, paymentId),
          eq(posPayments.ticketId, ticketId),
          eq(posPayments.orgId, ctx.tenantId),
        ),
      )
      .limit(1)
      .for('update');
    if (!payment) throw new PosError('payment not found', 'not_found');
    checkedPayment(payment);
    // FOR SHARE: an in-place rewrite never lands on a shift whose totals were stored.
    const [sellingShift] = await tx
      .select({ status: posShifts.status })
      .from(posShifts)
      .where(and(eq(posShifts.id, ticket.shiftId), eq(posShifts.orgId, ctx.tenantId)))
      .limit(1)
      .for('share');
    const emissions = await tx
      .select({ status: posEmissions.status })
      .from(posEmissions)
      .where(and(eq(posEmissions.orgId, ctx.tenantId), eq(posEmissions.ticketId, ticketId)));

    const path = assertTicketMutable(
      {
        ticket,
        shiftStatus: sellingShift?.status ?? 'closed',
        emitted: emissions.some((e) => e.status !== 'error'),
        periodLocked: await isTicketPeriodLocked(tx, ctx.tenantId, ticket.submittedAt),
      },
      // The CPE carries no tender: a method change is never a fiscal edit.
      { fiscal: false },
    );
    if (path === 'closed' && !input.canCorrectClosed)
      throw new PosError('correcting a closed shift needs pos:manage', 'manage_required');
    const spent = await creditSpentInTx(tx, ctx.tenantId, ticketId);
    if (spent > 0n) {
      const payments = await tx
        .select()
        .from(posPayments)
        .where(and(eq(posPayments.orgId, ctx.tenantId), eq(posPayments.ticketId, ticketId)));
      if (creditPaymentIds(payments, spent).includes(paymentId)) throw storeCredit();
    }

    // A closed shift may already carry pairs for this row: correct from where
    // the money sits now, never from the untouched original (I1).
    const corrections =
      path === 'closed'
        ? await tx
            .select({
              method: posPayments.method,
              amount: posPayments.amount,
              paidAt: posPayments.paidAt,
            })
            .from(posPayments)
            .where(
              and(
                eq(posPayments.orgId, ctx.tenantId),
                eq(posPayments.ticketId, ticketId),
                sql`${posPayments.metadata}->>'correctionOf' = ${paymentId}`,
              ),
            )
        : [];
    const now = new Date();
    const plan = planTenderChange(path, {
      payment: { ...payment, method: effectiveMethod(payment, corrections) },
      method: target.id,
      reason,
      actor: input.actor,
      now,
    });
    if (plan.kind === 'in_place') {
      await tx
        .update(posPayments)
        .set({ method: target.id, metadata: plan.metadata })
        .where(and(eq(posPayments.id, paymentId), eq(posPayments.orgId, ctx.tenantId)));
    } else {
      const open = await lockedOpenShiftInTx(tx, ctx.tenantId, input.actor.id, settings);
      if (!open) throw new PosError('no open shift for the correction', 'no_open_shift');
      await tx.insert(posPayments).values(
        plan.rows.map((row) => ({
          orgId: ctx.tenantId,
          ticketId,
          shiftId: open.id,
          method: row.method,
          amount: row.amount,
          paidAt: now,
          metadata: row.metadata,
        })),
      );
    }
    await recordAuditInTx(tx, ctx, {
      refType: 'pos_ticket',
      refId: ticketId,
      op: 'update',
      changes: [
        {
          field: 'payment.method',
          label: 'Método de pago',
          old: effectiveMethod(payment, corrections),
          new: target.id,
        },
        { field: 'reason', label: 'Motivo', old: null, new: reason },
      ],
      actor: input.actor,
    });
    return { path };
  });
}

// ---- accounting period locks (spec 2026-10-15 T4) ----

export function listPeriodLocks(ctx: CoreCtx): Promise<PosPeriodLock[]> {
  return withOrgCore(ctx, (tx) =>
    tx
      .select()
      .from(posPeriodLocks)
      .where(eq(posPeriodLocks.orgId, ctx.tenantId))
      .orderBy(desc(posPeriodLocks.period)),
  );
}

/** Lock or unlock one month. Idempotent: locking again refreshes who/when/note,
 *  unlocking an open month is a no-op. The route holds `finance:manage`.
 *  TODO(handoff): an unlock deletes the row and leaves no audit trace
 *  (`doc_audit_log.ref_id` is a uuid, a period is not) — see meta
 *  proposals/2026-10-15-hub-pos-shift-scoped-edits-followups.md item 1. */
export async function setPeriodLock(
  ctx: CoreCtx,
  input: { period: string; locked: boolean; note?: string | null; actor: Actor },
): Promise<PosPeriodLock[]> {
  const period = normalizePeriod(input.period);
  await withOrgCore(ctx, async (tx) => {
    // Gate pair first: receipt_period_v1 reads these rows under the same gate (spec 124).
    await lockStockWrite(tx, ctx);
    if (!input.locked) {
      await tx
        .delete(posPeriodLocks)
        .where(and(eq(posPeriodLocks.orgId, ctx.tenantId), eq(posPeriodLocks.period, period)));
      return;
    }
    await tx
      .insert(posPeriodLocks)
      .values({
        orgId: ctx.tenantId,
        period,
        lockedBy: input.actor.id,
        note: input.note?.trim() || null,
      })
      .onConflictDoUpdate({
        target: [posPeriodLocks.orgId, posPeriodLocks.period],
        set: { lockedBy: input.actor.id, lockedAt: new Date(), note: input.note?.trim() || null },
      });
  });
  return listPeriodLocks(ctx);
}

export function listTickets(
  ctx: CoreCtx,
  opts: { shiftId?: string; from?: Date; to?: Date; limit?: number } = {},
): Promise<PosTicket[]> {
  return withOrgCore(ctx, async (tx) => {
    const conds = [eq(posTickets.orgId, ctx.tenantId)];
    if (opts.shiftId) conds.push(eq(posTickets.shiftId, opts.shiftId));
    if (opts.from) conds.push(gte(posTickets.submittedAt, opts.from));
    if (opts.to) conds.push(lte(posTickets.submittedAt, opts.to));
    const tickets = await tx
      .select()
      .from(posTickets)
      .where(and(...conds))
      .orderBy(desc(posTickets.submittedAt))
      .limit(opts.limit ?? 100);
    return tickets.map((ticket) => checkedTicket(withoutVoidReason(ticket)));
  });
}

/** Detached line IDs are internal evidence for later voids. */
function withoutVoidFollowups(ticket: PosTicket): PosTicket {
  if (!ticket.metadata) return ticket;
  const { voidAppointmentFollowups: _ids, ...metadata } = ticket.metadata as Record<
    string,
    unknown
  >;
  return { ...ticket, metadata };
}

/** Why a sale was voided is read on the page of that sale, not in lists or by the assistant. */
function withoutVoidReason(ticket: PosTicket): PosTicket {
  if (!ticket.metadata) return ticket;
  const { voidReason: _reason, ...metadata } = withoutVoidFollowups(ticket).metadata as Record<
    string,
    unknown
  >;
  return { ...ticket, metadata };
}

export interface TicketRef {
  id: string;
  humanId: string | null;
  status: string;
}

/** Batch label lookup for cross-record links (e.g. stock entry provenance) —
 *  avoids a per-row `getTicket` when a caller only needs id/humanId/status. */
export async function listTicketRefs(ctx: CoreCtx, ids: string[]): Promise<TicketRef[]> {
  const unique = [...new Set(ids)];
  if (!unique.length) return [];
  return withOrgCore(ctx, (tx) =>
    tx
      .select({ id: posTickets.id, humanId: posTickets.humanId, status: posTickets.status })
      .from(posTickets)
      .where(and(eq(posTickets.orgId, ctx.tenantId), inArray(posTickets.id, unique))),
  );
}

export async function getTicket(
  ctx: CoreCtx,
  id: string,
): Promise<{
  ticket: PosTicket;
  lines: PosTicketLine[];
  payments: PosPayment[];
  emissions: PosEmission[];
  /** Cashier display name for `ticket.createdBy`, resolved through `profiles`
   *  (the global identity table, so on the plain core handle). Fail-soft. */
  createdByName: string | null;
  /** `fin_invoices.id` once the ticket is bridged through
   *  `invoice_provider_ref`; null for every unbridged ticket. */
  invoiceId: string | null;
  /** The selling shift's state decides the edit path (spec 2026-10-15: open =
   *  in place, closed = correction pair on the current open shift). */
  shiftStatus: string;
  /** The accountant locked this ticket's month: no mutation is possible (T4). */
  periodLocked: boolean;
  /** The void gave the money back (refund row or client credit); false while live. */
  moneyReturned: boolean;
} | null> {
  const found = await withOrgCore(ctx, async (tx) => {
    const [ticket] = await tx
      .select()
      .from(posTickets)
      .where(and(eq(posTickets.id, id), eq(posTickets.orgId, ctx.tenantId)))
      .limit(1);
    if (!ticket) return null;
    const [shift] = await tx
      .select({ status: posShifts.status })
      .from(posShifts)
      .where(and(eq(posShifts.id, ticket.shiftId), eq(posShifts.orgId, ctx.tenantId)))
      .limit(1);
    const periodLocked = await isTicketPeriodLocked(tx, ctx.tenantId, ticket.submittedAt);
    const lines = await tx
      .select()
      .from(posTicketLines)
      .where(eq(posTicketLines.ticketId, id))
      .orderBy(asc(posTicketLines.lineNo));
    const payments = await tx
      .select()
      .from(posPayments)
      .where(eq(posPayments.ticketId, id))
      .orderBy(asc(posPayments.paidAt));
    return {
      ticket: checkedTicket(withoutVoidFollowups(ticket)),
      lines: lines.map(checkedTicketLine),
      payments: payments.map(checkedPayment),
      shiftStatus: shift?.status ?? 'closed',
      periodLocked,
      moneyReturned:
        ticket.status === 'void' &&
        (await moneyReturnedInTx(tx, ctx.tenantId, ticket.id, payments)),
    };
  });
  if (!found) return null;
  // Rows stuck 'pending' here are the shadow-emission loss measure (spec §4
  // step 3 — a frozen/crashed runtime never got to update the row).
  const emissions = await listEmissionsForTicket(ctx, id);
  const createdByName = found.ticket.createdBy
    ? await ctx.db
        .select({ displayName: profiles.displayName, email: profiles.email })
        .from(profiles)
        .where(eq(profiles.id, found.ticket.createdBy))
        .limit(1)
        .then((rows) => rows[0]?.displayName || rows[0]?.email || null)
        .catch(() => null)
    : null;
  const invoiceId = found.ticket.invoiceProviderRef
    ? await withOrgCore(ctx, (tx) =>
        tx
          .select({ id: finInvoices.id })
          .from(finInvoices)
          .where(
            and(
              eq(finInvoices.orgId, ctx.tenantId),
              eq(finInvoices.providerRef, found.ticket.invoiceProviderRef as string),
            ),
          )
          .limit(1),
      )
        .then((rows) => rows[0]?.id ?? null)
        .catch(() => null)
    : null;
  return { ...found, emissions, createdByName, invoiceId };
}

// ---- sellables ----

/**
 * Auto-code from a product name when the wizard leaves code blank.
 *
 * Delegates to the shared rail: initials of the words, capped at 4 chars,
 * uppercase alphanumerics only (`Malar Saypha Volume Plus` → `MSVP`). The old
 * implementation produced hyphenated, unbounded codes (`BOTOX 50U` →
 * `BOTOX-50U`), which is what let 6-character hyphenated near-twins like
 * `CM-SVP` and `RS-SVP` into the catalog beside `CMSVP` and `RSSVP`.
 *
 * Kept as a named export (not inlined) because the API layer and tests both
 * reference it as POS's entry point to code generation.
 */
export function slugifyCode(name: string): string {
  return suggestCode(name.trim());
}

export interface SellableRow {
  productId: string;
  code: string;
  name: string;
  /** Free-text `fin_products.category`. NOT the taxonomy — see `taxonomy.kind`. */
  category: string | null;
  unitPrice: number | null;
  active: boolean;
  /**
   * The stored, operator-chosen `fin_products.kind`, except 'bundle': a
   * DERIVED projection for a service with fin_product_components rows (it
   * delivers other sellables).
   */
  kind: 'product' | 'service' | 'bundle';
  /** Units sellable from the recipe's ingredients (see applyRecipeAvailability);
   *  null when the sellable has no recipe, i.e. does not touch stock. */
  stockQty: number | null;
  hasMapping: boolean;
  /** Σ sessions over the package's service edges; 0 when not a package. */
  packageSessions: number;
  /** Items this entry's OWN stk_consumption consumes, by name. */
  consumedItemNames: string[];
  /**
   * The two grouping axes, DERIVED on every read rather than stored.
   *
   * Deliberate: an inferred classification written into the table becomes
   * indistinguishable from a confirmed one, and 47 of 81 products have no stock
   * mapping to confirm against. Deriving keeps `$lib/catalog/taxonomy.ts` the
   * single source of truth, makes improving the rules a code change instead of a
   * data migration, and means nothing false is ever persisted. `metadata.zone` /
   * `metadata.line` are read as MANUAL OVERRIDES only, and win when present.
   */
  taxonomy: Taxonomy;
}

type SellableSqlRow = {
  id: string;
  code: string;
  name: string;
  category: string | null;
  unit_price: string | null;
  active: boolean;
  /** Stored catalog kind (migration 20261010120000). */
  kind: string | null;
  has_mapping: boolean;
  is_bundle: boolean;
  package_sessions: string | number | null;
  metadata: unknown;
  consumed_item_names: string[] | null;
};

/** `kind` is DERIVED, never stored: a product row is 'product' iff a stk_items
 *  row links to it via finProductId, else 'service'. An item that exists but
 *  has no bins yet still yields stockQty 0 (the query's coalesce + this `?? 0`
 *  belt-and-suspenders) — null means "not stock-tracked", never a crash. */
/**
 * Manual overrides only. A stored value is trusted (a human set it); anything
 * absent or unrecognised falls back to the derived value, so a typo in metadata
 * can never mint a phantom group the way a free-text column would.
 */
function applyTaxonomyOverrides(
  derived: Taxonomy,
  metadata: unknown,
  storedCategory?: string | null,
): Taxonomy {
  // A non-null `fin_products.category` is a human classification (the 2026-07-25
  // cleanup set Retail/Prenda explicitly). It outranks whatever the name-based
  // rules would infer, so the board groups those rows where a person put them.
  const withCategory = (t: Taxonomy): Taxonomy =>
    storedCategory ? { ...t, category: storedCategory as Taxonomy['category'] } : t;
  if (!metadata || typeof metadata !== 'object') return withCategory(derived);
  const md = metadata as { zone?: unknown; line?: unknown };
  const out = { ...derived };
  if (typeof md.zone === 'string' && md.zone in ZONE_LABELS) {
    out.zone = md.zone as Taxonomy['zone'];
    out.zoneSource = 'manual';
  }
  if (typeof md.line === 'string' && md.line in LINE_LABELS) {
    out.line = md.line as Taxonomy['line'];
    out.lineSource = 'manual';
    // The coarse kind follows the line, so an overridden line must re-derive it.
    out.category = inferCategory(out.line);
  }
  return withCategory(out);
}

function mapSellableRow(r: SellableSqlRow): SellableRow {
  const name = String(r.name);
  const code = String(r.code);
  const consumed = Array.isArray(r.consumed_item_names) ? r.consumed_item_names : [];
  const isBundle = r.is_bundle === true;
  return {
    productId: String(r.id),
    code,
    name,
    category: r.category != null ? String(r.category) : null,
    unitPrice: r.unit_price != null ? storedDecimalNumber(r.unit_price) : null,
    active: r.active === true,
    // Stored, operator-chosen kind (migration 20261010120000); 'bundle' stays a
    // derived projection — a service whose components include a service — so the
    // till's one-priced-line-mints-grants path is untouched.
    kind: isBundle ? 'bundle' : r.kind === 'product' ? 'product' : 'service',
    stockQty: null, // set from the recipe by applyRecipeAvailability
    hasMapping: r.has_mapping === true,
    packageSessions: Number(r.package_sessions ?? 0),
    consumedItemNames: consumed.map(String),
    taxonomy: applyTaxonomyOverrides(
      classify(name, code, consumed, isBundle),
      r.metadata,
      r.category != null ? String(r.category) : null,
    ),
  };
}

function sellableMergeSql() {
  return sql`
      select p.id, p.code, p.name, p.category, p.unit_price, p.active, p.metadata, p.kind,
             exists(select 1 from stk_consumption c where c.fin_product_id = p.id) as has_mapping,
             exists(
               select 1 from fin_product_components bc
               where bc.bundle_product_id = p.id and bc.org_id = p.org_id
             ) as is_bundle,
             -- Sessions the package delivers (Σ child qty).
             coalesce((
               select sum(bs.qty) from fin_product_components bs
               where bs.bundle_product_id = p.id and bs.org_id = p.org_id
             ), 0)::float8 as package_sessions,
             -- Every insumo this product consumes, for taxonomy derivation.
             coalesce((
               select array_agg(ci.name order by ci.name)
               from stk_consumption cc
               join stk_items ci on ci.id = cc.item_id and ci.org_id = cc.org_id
               where cc.fin_product_id = p.id and cc.org_id = p.org_id
             ), '{}')::text[] as consumed_item_names
      from fin_products p`;
}

/**
 * Merged catalog, point of entry for POS item pickers: active fin_products
 * with an exists-flag on stk_consumption — ONE query, no N+1 per row — then
 * the recipe-derived stock badge (applyRecipeAvailability).
 *
 * `includeInactive` defaults to false (unchanged behavior for every existing
 * caller — POS sell screen, gateway query tool); only the catalog manager
 * passes it true so deactivated sellables stay reachable/reactivatable.
 */
export async function listSellables(
  ctx: CoreCtx,
  opts: { includeInactive?: boolean } = {},
): Promise<SellableRow[]> {
  const warehouseId = await resolveDefaultWarehouse(ctx);
  // The merge reads only `catalog` tables; stock availability below stays live.
  return versionedRead(
    ctx.tenantId,
    ['catalog'],
    `sellables:${opts.includeInactive ? 'all' : 'active'}`,
    () =>
      withOrgCore(ctx, async (tx) => {
        const activeFilter = opts.includeInactive ? sql`` : sql`and p.active = true`;
        const rows = (await tx.execute(sql`${sellableMergeSql()}
          where p.org_id = ${ctx.tenantId} ${activeFilter}
          order by p.name`)) as unknown as SellableSqlRow[];
        return rows.map(mapSellableRow);
      }),
  ).then(async (rows) => {
    await applyRecipeAvailability(ctx, rows, warehouseId);
    return rows;
  });
}

/** Same merge as listSellables for a single product, active-or-not — create
 *  and update both need the fresh row back regardless of active state. */
async function getSellableRow(ctx: CoreCtx, productId: string): Promise<SellableRow> {
  const warehouseId = await resolveDefaultWarehouse(ctx);
  const rows = (await withOrgCore(ctx, (tx) =>
    tx.execute(sql`${sellableMergeSql()}
      where p.org_id = ${ctx.tenantId} and p.id = ${productId}`),
  )) as unknown as SellableSqlRow[];
  if (!rows[0]) throw new PosError('sellable not found', 'not_found');
  const row = mapSellableRow(rows[0]);
  await applyRecipeAvailability(ctx, [row], warehouseId);
  return row;
}

function isCategoryForeignKeyViolation(e: unknown): boolean {
  let current = e;
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth++) {
    const candidate = current as {
      code?: unknown;
      constraint?: unknown;
      constraint_name?: unknown;
      cause?: unknown;
    };
    if (
      candidate.code === '23503' &&
      (candidate.constraint === 'fin_products_category_fk' ||
        candidate.constraint_name === 'fin_products_category_fk')
    )
      return true;
    current = candidate.cause;
  }
  return false;
}

export interface SellableInput {
  name: string;
  code?: string;
  category?: string | null;
  unitPrice: number | null;
  kind: 'product' | 'service';
  trackStock?: boolean;
  uom?: string;
  /**
   * Sell an EXISTING stk_item (the raw-material case: a mask, a vial — "the
   * POS section can publish raw ingredients"): adds a recipe row of 1 stock
   * unit of it. Mutually exclusive with `trackStock`; when both are sent,
   * this wins.
   */
  itemId?: string;
  consumption?: Array<{ itemId: string; qtyPerUnit: number; note?: string | null }>;
  active?: boolean;
}

/** A refused catalog save as the POS wire contract names it. The transaction is already rolled back. */
function catalogSaveError(e: unknown, code: string): unknown {
  if (isCategoryForeignKeyViolation(e))
    return new PosError('category is not an active catalog option', 'invalid_category');
  if (isUniqueViolation(e)) return new PosError(`code ${code} is already taken`, 'code_taken');
  if (e instanceof StockError) return new PosError(e.message, e.code);
  return e;
}

/** The product, its stock item and its whole recipe commit together, or none of them does. */
export async function createSellable(
  ctx: CoreCtx,
  input: SellableInput,
  actor: Actor,
): Promise<SellableRow> {
  const code = input.code ? normalizeCode(input.code) : slugifyCode(input.name);
  // Validate at the trust boundary, not just in the wizard: this is also the
  // path the gateway's pos tools and any direct API caller take, and `code`
  // becomes a permanent business key the invoice sync resolves against.
  const err = codeError(code);
  if (err) {
    throw new PosError(
      err === 'empty' ? 'name or code required' : `code ${code} is not a valid catalog code`,
      'invalid_code',
    );
  }
  const unitPrice =
    input.unitPrice == null
      ? null
      : withMoneyError('invalid_amount', () => decimalToNumber(input.unitPrice!));
  const active = input.active ?? true;

  // Backward compatibility: the existing wizard/gateway contract lets a
  // caller intentionally create a sellable with a new free-text category.
  // Only CREATE promotes that value into a managed option; PATCH remains
  // strict so stale clients cannot resurrect a renamed/deleted category.
  const newItem = !input.itemId && input.kind === 'product' && input.trackStock;
  const touchesStock = Boolean(input.itemId || newItem || input.consumption?.length);

  const product = await withOrgCore(ctx, async (tx) => {
    // The stock gate comes first, as in every other stock writer.
    const guard = touchesStock ? await lockStockWrite(tx, ctx) : null;
    if (input.category != null) await ensureProductCategoryInTx(tx, ctx, input.category);
    await upsertProductInTx(tx, ctx, {
      code,
      name: input.name,
      category: input.category ?? null,
      unitPrice,
      active,
      kind: input.kind,
    });
    const [row] = await tx
      .select({ id: finProducts.id })
      .from(finProducts)
      .where(and(eq(finProducts.orgId, ctx.tenantId), eq(finProducts.code, code)))
      .limit(1);
    if (!row) throw new PosError('product write did not persist', 'write_failed');
    if (!guard) return row;

    // What backs a product (an existing item, or a fresh tracked one) is ONE
    // recipe row like any other (meta spec 024): a sale draws 1 stock unit of
    // the item, written in its consumption uom. One item may back many sellables.
    let stockItemId = input.itemId ?? null;
    if (newItem) {
      try {
        const item = { code, name: input.name, uom: input.uom ?? 'unit' };
        stockItemId = (await createItemInTx(tx, ctx, item)).id;
      } catch (e) {
        // Never adopted silently: the item may hold someone else's stock.
        if (isUniqueViolation(e))
          throw new PosError(`a stock item with code ${code} already exists`, 'stock_code_taken');
        throw e;
      }
    }
    const recipe = [...(input.consumption ?? [])];
    if (stockItemId && !recipe.some((c) => c.itemId === stockItemId)) {
      const [info] = await getItemUomInfoInTx(tx, ctx, [stockItemId]);
      if (!info) throw new PosError('stock item not found', 'item_not_found');
      recipe.unshift({ itemId: stockItemId, qtyPerUnit: info.unitsPerStockUom ?? 1 });
    }
    for (const c of recipe) {
      await setConsumptionInTx(
        tx,
        ctx,
        guard,
        {
          finProductId: row.id,
          itemId: c.itemId,
          qtyPerUnit: c.qtyPerUnit,
          note: c.note ?? null,
        },
        actor,
      );
    }
    return row;
  }).catch((e: unknown) => {
    throw catalogSaveError(e, code);
  });
  await (input.category != null ? bustProductCategories(ctx) : bustFinanceCache(ctx));

  // Slice 3 of 2026-10-10-hub-catalog-service-unification: every save keeps
  // the scheduling row in sync (no-op when the row is already current, heals
  // on the next save if this one fails after the product already committed).
  await syncEventTypeForSellable(ctx, product.id);
  return getSellableRow(ctx, product.id);
}

/**
 * Patch product fields via upsertProduct (unset patch fields fall back to the
 * current row). `consumption` PRESENT (even `[]`) is a replace-set FOR THIS
 * PRODUCT ONLY: listConsumptionInTx is filtered by finProductId, so a mapping
 * belonging to another product is never read or deleted — rows missing from
 * the new array are removed via deleteConsumptionInTx, the rest upserted via
 * setConsumptionInTx. `consumption` omitted leaves existing mappings untouched.
 * One transaction: a refusal anywhere keeps the product and its recipe as they were.
 */
export async function updateSellable(
  ctx: CoreCtx,
  productId: string,
  patch: Partial<SellableInput>,
  actor: Actor,
): Promise<SellableRow> {
  await withOrgCore(ctx, (tx) => updateSellableInTx(tx, ctx, productId, patch, actor)).catch(
    (e: unknown) => {
      throw catalogSaveError(e, patch.code ? normalizeCode(patch.code) : '');
    },
  );
  await bustFinanceCache(ctx);

  // Slice 3 of 2026-10-10-hub-catalog-service-unification: every save keeps
  // the scheduling row in sync (no-op when the row is already current, heals
  // on the next save if this one fails after the product already committed).
  await syncEventTypeForSellable(ctx, productId);
  return getSellableRow(ctx, productId);
}

async function updateSellableInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  productId: string,
  patch: Partial<SellableInput>,
  actor: Actor,
): Promise<void> {
  const guard = patch.consumption !== undefined ? await lockStockWrite(tx, ctx) : null;
  const [current] = await tx
    .select()
    .from(finProducts)
    .where(and(eq(finProducts.id, productId), eq(finProducts.orgId, ctx.tenantId)))
    .limit(1);
  if (!current) throw new PosError('sellable not found', 'not_found');

  const code = patch.code ? normalizeCode(patch.code) : current.code;
  const name = patch.name ?? current.name;
  const category = patch.category !== undefined ? patch.category : current.category;
  const unitPrice =
    patch.unitPrice !== undefined
      ? patch.unitPrice === null
        ? null
        : withMoneyError('invalid_amount', () => decimalToNumber(patch.unitPrice!))
      : current.unitPrice == null
        ? null
        : storedDecimalNumber(current.unitPrice);
  const active = patch.active !== undefined ? patch.active : current.active;

  if (codeError(code) !== null) {
    throw new PosError(`code ${code} is not a valid catalog code`, 'invalid_code');
  }

  // Refused BEFORE any write, so a rejected consumption never leaves the
  // product fields half-saved. See blockedPackageConsumption for the rule.
  const existingConsumption =
    patch.consumption !== undefined
      ? await listConsumptionInTx(tx, ctx, { finProductId: productId })
      : null;
  if (patch.consumption !== undefined && existingConsumption) {
    const stored = new Set(existingConsumption.map((r) => r.itemId));
    const added = patch.consumption.filter((c) => !stored.has(c.itemId));
    if (added.length) {
      const blocked = blockedPackageConsumption(
        added,
        await itemsConsumedByIncludedServices(tx, ctx, productId),
      );
      if (blocked.length)
        throw new PosError(
          'a package does not re-declare the consumption of a service it includes — that insumo stays on the base service',
          'package_service_consumption',
        );
    }
  }

  /*
   * ★ A code change must RENAME this row, never insert a new one.
   *
   * This used to call upsertProduct, which conflicts on (org_id, code). With a
   * CHANGED code there is no conflict, so it INSERTED a second product and left
   * the original untouched — the edit silently forked the catalog. That is
   * exactly how `CM-SVP`, `RS-SVP`, `RS-O4` and `RO-I` appeared on 2026-07-20
   * within four minutes of each other, each a hyphenated twin of a code that
   * already existed, each with zero sales. Updating by id makes a rename a
   * rename, and turns the unique index into the right error instead of a
   * silent duplicate.
   */
  if (code !== current.code) {
    // `code` is the SUSII sync's business key: loadProductMap() maps
    // fin_products.code → id, and upsertInvoicesBatch re-inserts every invoice
    // line resolving product_id through it. Renaming a product that already has
    // billing history detaches that history the next time those invoices sync.
    // Refuse until the alias table exists to carry the old code forward.
    const billedRows = (await tx.execute(
      sql`select count(*)::int as n from fin_invoice_items
          where org_id = ${ctx.tenantId} and code = ${current.code}`,
    )) as unknown as Array<{ n: number }> | undefined;
    const billedCount = billedRows?.[0]?.n ?? 0;
    if (billedCount > 0) {
      throw new PosError(
        `code ${current.code} has ${billedCount} billed invoice lines and cannot be renamed`,
        'code_locked',
      );
    }
  }

  // Stock is tracked through recipe rows only (meta spec 024): there is no
  // per-sellable stock flag or uom left to change. Refuse rather than drop a
  // caller's request silently (the operator would see a green save that did
  // nothing).
  if (patch.trackStock === true || patch.uom !== undefined) {
    throw new PosError(
      'stock is tracked through supply consumption: add the item as a consumption row',
      'stock_via_consumption',
    );
  }
  let kind: 'service' | 'product' | undefined;
  if (patch.kind !== undefined && patch.kind !== current.kind) {
    // Operator-chosen kind (spec 2026-10-10 Slice 1, invariant I2): a service
    // with service components cannot become a product (products are composed
    // of products only). Product → service is always allowed: "service" only
    // adds scheduling on top of a sellable.
    if (patch.kind === 'product') {
      const [component] = await tx
        .select({ id: finProductComponents.id })
        .from(finProductComponents)
        .where(
          and(
            eq(finProductComponents.bundleProductId, productId),
            eq(finProductComponents.orgId, ctx.tenantId),
          ),
        )
        .limit(1);
      if (component) {
        throw new PosError(
          'a service composed of services cannot become a product; remove its service components first',
          'kind_has_services',
        );
      }
    }
    kind = patch.kind;
  }

  await tx
    .update(finProducts)
    .set({
      code,
      name,
      category,
      unitPrice: unitPrice == null ? null : String(unitPrice),
      active,
      ...(kind ? { kind } : {}),
      updatedAt: new Date(),
    })
    .where(and(eq(finProducts.id, productId), eq(finProducts.orgId, ctx.tenantId)));

  if (guard && patch.consumption !== undefined) {
    const existing = existingConsumption ?? [];
    const keep = new Set(patch.consumption.map((c) => c.itemId));
    for (const row of existing) {
      if (!keep.has(row.itemId)) await deleteConsumptionInTx(tx, ctx, guard, row.id);
    }
    for (const c of patch.consumption) {
      await setConsumptionInTx(
        tx,
        ctx,
        guard,
        {
          finProductId: productId,
          itemId: c.itemId,
          qtyPerUnit: c.qtyPerUnit,
          note: c.note ?? null,
        },
        actor,
      );
    }
  }
}

// ---- bundles (fin_product_components) ----

export interface BundleEdge {
  id: string;
  bundleProductId: string;
  childProductId: string;
  childName: string;
  childCode: string;
  childUnitPrice: number | null;
  qty: number;
  lineNo: number;
}

/**
 * Every bundle edge in the org, joined to the child's display fields.
 *
 * Org-wide in ONE query (same shape as listAllComponentEdges): the catalog page
 * renders children under any number of expanded bundles, and a per-bundle fetch
 * would be an N+1 across the whole table.
 */
export async function listBundleEdges(ctx: CoreCtx): Promise<BundleEdge[]> {
  return versionedRead(ctx.tenantId, ['catalog'], 'bundle-edges', () => loadBundleEdges(ctx));
}

async function loadBundleEdges(ctx: CoreCtx): Promise<BundleEdge[]> {
  const rows = (await withOrgCore(ctx, (tx) =>
    tx.execute(sql`
      select bc.id, bc.bundle_product_id, bc.child_product_id, bc.qty, bc.line_no,
             cp.name as child_name, cp.code as child_code, cp.unit_price as child_unit_price
      from fin_product_components bc
      join fin_products cp on cp.id = bc.child_product_id and cp.org_id = bc.org_id
      where bc.org_id = ${ctx.tenantId}
      order by bc.bundle_product_id, bc.line_no, cp.name`),
  )) as unknown as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    id: String(r.id),
    bundleProductId: String(r.bundle_product_id),
    childProductId: String(r.child_product_id),
    childName: String(r.child_name),
    childCode: String(r.child_code),
    childUnitPrice: r.child_unit_price != null ? storedDecimalNumber(r.child_unit_price) : null,
    qty: Number(r.qty),
    lineNo: Number(r.line_no ?? 0),
  }));
}

/**
 * Items the services INCLUDED in this package already consume — the pack's own
 * consumption may not re-declare them (owner rule 2026-10-12, see
 * `blockedPackageConsumption`). Empty for a sellable that is not a package.
 */
async function itemsConsumedByIncludedServices(
  tx: CoreTx,
  ctx: CoreCtx,
  bundleProductId: string,
): Promise<string[]> {
  const rows = (await tx.execute(sql`
      select distinct c.item_id
      from fin_product_components bc
      join stk_consumption c
        on c.fin_product_id = bc.child_product_id and c.org_id = bc.org_id
      where bc.org_id = ${ctx.tenantId} and bc.bundle_product_id = ${bundleProductId}`)) as unknown as
    Array<{ item_id: unknown }> | undefined;
  return (rows ?? []).map((r) => String(r.item_id));
}

/**
 * Add or update one bundle → child edge (idempotent on the pair).
 *
 * Cycle guard is ONE level deep on purpose: a bundle may not contain a product
 * that is itself a bundle. Nesting would need a full DAG walk (and a decision
 * about how nested pricing and stock issue compose), and nothing in this
 * catalog needs it — "Dúo MIFILL" contains two leaf services. Rejecting it
 * outright is far safer than allowing a graph the rest of the code cannot yet
 * traverse. Lift this to a real path check when a nested bundle is actually
 * required.
 */
export async function setBundleComponent(ctx: CoreCtx, input: BundleComponentInput): Promise<void> {
  // Validation and upsert share ONE transaction under the gate pair, so no bundle/nesting
  // change can slip between them (spec 124).
  await withOrgCore(ctx, async (tx) => {
    await lockStockWrite(tx, ctx);
    await setBundleComponentInTx(tx, ctx, input);
  });
  await bustFinanceCache(ctx);
}

interface BundleComponentInput {
  bundleProductId: string;
  childProductId: string;
  qty: number;
  lineNo?: number;
}

/** Callers hold the stock gate (`lockStockWrite`) on this transaction. */
async function setBundleComponentInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  input: BundleComponentInput,
): Promise<void> {
  if (input.bundleProductId === input.childProductId) {
    throw new PosError('a bundle cannot contain itself', 'bundle_self_ref');
  }
  if (!(input.qty > 0)) throw new PosError('qty must be greater than 0', 'invalid_qty');

  const guard = (await tx.execute(sql`
      select
        (select count(*)::int from fin_products p
          where p.org_id = ${ctx.tenantId}
            and p.id in (${input.bundleProductId}, ${input.childProductId})) as found,
        (select count(*)::int from fin_product_components c
          where c.org_id = ${ctx.tenantId}
            and c.bundle_product_id = ${input.childProductId}) as child_is_bundle,
        (select count(*)::int from fin_product_components c
          where c.org_id = ${ctx.tenantId}
            and c.child_product_id = ${input.bundleProductId}
            and not exists (select 1 from fin_product_components own
              where own.org_id = c.org_id and own.bundle_product_id = c.child_product_id)) as parent_is_included`)) as unknown as Array<{
    found: number;
    child_is_bundle: number;
    parent_is_included: number;
  }>;
  // Both ids must belong to THIS org — an id from another tenant would
  // otherwise be linkable, since these are plain uuid columns.
  if ((guard[0]?.found ?? 0) !== 2) throw new PosError('product not found', 'not_found');
  if ((guard[0]?.child_is_bundle ?? 0) > 0) {
    throw new PosError('a bundle cannot contain another bundle', 'bundle_nested');
  }
  // The same rule from the other side: a service that is part of a package cannot become one.
  if ((guard[0]?.parent_is_included ?? 0) > 0) {
    throw new PosError('a service included in a bundle cannot become a bundle', 'bundle_nested');
  }
  await tx.execute(sql`
      insert into fin_product_components (org_id, bundle_product_id, child_product_id, qty, line_no)
      values (${ctx.tenantId}, ${input.bundleProductId}, ${input.childProductId},
              ${String(input.qty)}, ${input.lineNo ?? 0})
      on conflict (org_id, bundle_product_id, child_product_id)
      do update set qty = excluded.qty, line_no = excluded.line_no, updated_at = now()`);
}

/**
 * Replace a package's included services and set its validity in ONE transaction:
 * a refused service keeps the old services and the old validity. `components`
 * omitted leaves the services alone, `[]` removes them all.
 */
export async function replacePackage(
  ctx: CoreCtx,
  bundleProductId: string,
  input: {
    components?: Omit<BundleComponentInput, 'bundleProductId'>[];
    packageValidityDays?: number | null;
  },
): Promise<void> {
  const { components } = input;
  await withOrgCore(ctx, async (tx) => {
    if (components) await lockStockWrite(tx, ctx);
    if (input.packageValidityDays !== undefined)
      await setPackageValidityDaysInTx(tx, ctx, bundleProductId, input.packageValidityDays);
    if (!components) return;
    // Added before the rest is removed: the nesting rule must still see an existing package.
    for (const [i, c] of components.entries())
      await setBundleComponentInTx(tx, ctx, { bundleProductId, ...c, lineNo: c.lineNo ?? i });
    const keep = components.map((c) => c.childProductId);
    await tx
      .delete(finProductComponents)
      .where(
        and(
          eq(finProductComponents.orgId, ctx.tenantId),
          eq(finProductComponents.bundleProductId, bundleProductId),
          keep.length ? notInArray(finProductComponents.childProductId, keep) : undefined,
        ),
      );
  });
  await bustFinanceCache(ctx);
}

/**
 * `packageValidityDays` lives in `fin_products.metadata` rather than a column:
 * it is meaningful only for a sellable that HAS bundle edges, and the catalog
 * already carries per-product metadata (aliases, taxonomy). Null clears it.
 */
async function setPackageValidityDaysInTx(
  tx: CoreTx,
  ctx: CoreCtx,
  productId: string,
  days: number | null,
): Promise<void> {
  const value = days == null || !(days > 0) ? null : Math.floor(days);
  const [row] = await tx
    .update(finProducts)
    .set({
      // Merge, never replace — metadata holds aliases the invoice sync
      // resolves through.
      metadata: sql`coalesce(${finProducts.metadata}, '{}'::jsonb) || ${JSON.stringify({ packageValidityDays: value })}::jsonb`,
      updatedAt: new Date(),
    })
    .where(and(eq(finProducts.id, productId), eq(finProducts.orgId, ctx.tenantId)))
    .returning({ id: finProducts.id });
  if (!row) throw new PosError('product not found', 'not_found');
}

export async function getPackageValidityDays(
  ctx: CoreCtx,
  productId: string,
): Promise<number | null> {
  const [row] = await withOrgCore(ctx, (tx) =>
    tx
      .select({ metadata: finProducts.metadata })
      .from(finProducts)
      .where(and(eq(finProducts.id, productId), eq(finProducts.orgId, ctx.tenantId)))
      .limit(1),
  );
  if (!row) throw new PosError('product not found', 'not_found');
  return packageValidityDays(row.metadata);
}

export async function deleteBundleComponent(ctx: CoreCtx, id: string): Promise<boolean> {
  const rows = (await withOrgCore(ctx, async (tx) => {
    await lockStockWrite(tx, ctx);
    return tx.execute(sql`
      delete from fin_product_components
      where id = ${id} and org_id = ${ctx.tenantId}
      returning id`);
  })) as unknown as unknown[];
  if (rows.length) await bustFinanceCache(ctx);
  return rows.length > 0;
}
