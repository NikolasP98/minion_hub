import { and, asc, eq, gte, isNull, lte, or, sql } from 'drizzle-orm';
import { decimalToMinor, minorToDecimal } from '$lib/money/decimal';
import type { CoreCtx } from '$server/auth/core-ctx';
import { withOrgCore, type CoreTx } from '$server/db/with-org-core';
import {
  finCosts,
  finCostTypeSettings,
  finSalesSourceSettings,
  finSettings,
  type FinCost,
} from '$server/db/pg-finance-schema';
import { posPeriodLocks } from '$server/db/pg-pos-schema';
import { closedMonthChanged, type CountedCost } from '$lib/finance/closed-months';
import {
  costInWindow,
  coveredDays,
  daysBetween,
  isDay,
  monthOf,
  monthRange,
  type CostCadence,
  type DayRange,
} from '$lib/finance/cost-allocation';
import {
  DEFAULT_COST_TYPES,
  isBuiltInCostType,
  MAX_COST_AMOUNT,
  OTHER_COST_TYPE,
  type CostType,
} from '$lib/finance/cost-types';
import { DEFAULT_FINANCE_CURRENCY } from '$lib/finance/defaults';
import { resolvePeriodWindow } from '$lib/finance/period';
import { netAfterDeductions } from '$lib/finance/revenue-metrics';
import {
  chooseSource,
  closedMonthSwitched,
  cutWindow,
  isMonth,
  readSalesSource,
  type SalesSource,
  type SourceEntry,
  type SourcePart,
} from '$lib/finance/sales-source';
import { effectiveModuleEnabled, type ModuleStates } from '$lib/modules/availability';
import type { OrgKind } from '$lib/org-kind';
import { dateKeyAddMonths, instantDateKey } from '$lib/time/zoned';
import { computeChanges, listEntityTimeline, recordAuditInTx } from './activity.service';
import { nextWriteTimestamp, staleGuard } from './errors';
import {
  DEFAULT_FIN_SETTINGS,
  financeDataSpan,
  financeSummary,
  getFinSettings,
} from './finance.service';
import { tillSales } from './pos/till-sales';
import { lockStockWrite } from './stock.service';

/** Operating costs and the result they lead to (meta spec 214). Callers check the permission. */

export type CostErrorCode =
  | 'invalid_cost'
  | 'invalid_types'
  | 'invalid_source'
  | 'type_in_use'
  | 'period_locked'
  | 'stale'
  | 'till_off'
  | 'not_found';

export class CostError extends Error {
  constructor(
    message: string,
    readonly code: CostErrorCode,
    /** The closed 'YYYY-MM' month, for `period_locked`. */
    readonly month?: string,
  ) {
    super(message);
    this.name = 'CostError';
  }
}

export interface CostInput {
  typeId: string;
  cadence: CostCadence;
  amount: number;
  coversFrom: string;
  coversTo: string | null;
  note: string | null;
}

export interface CostView extends CostInput {
  id: string;
  currency: string;
  /** What counts in the picked days, up to today. 0 when removed or in another currency. */
  counted: number;
  createdAt: string;
  updatedAt: string;
  voidedAt: string | null;
}

export interface CostActor {
  id: string | null;
  name: string | null;
}

const TRACKED = ['typeId', 'cadence', 'amount', 'coversFrom', 'coversTo', 'note'].map((field) => ({
  field,
  label: field,
}));

const cents = (amount: string | number) => Math.round(Number(amount) * 100);
const money = (value: number) => value / 100;

/** Trims and checks a cost. The table repeats the day rules; here they get a readable error. */
function checkCost(input: CostInput): CostInput {
  const invalid = (message: string) => new CostError(message, 'invalid_cost');
  const { cadence, amount, coversFrom, coversTo } = input;
  if (!Number.isFinite(amount) || amount < 0.01 || amount > MAX_COST_AMOUNT)
    throw invalid('amount must be above 0');
  if (Math.abs(amount * 100 - Math.round(amount * 100)) > 1e-4)
    throw invalid('amount has more than two decimals');
  if (!isDay(coversFrom) || (coversTo !== null && !isDay(coversTo)))
    throw invalid('covered days must be YYYY-MM-DD');
  if (coversTo !== null && coversTo < coversFrom)
    throw invalid('the last day is before the first day');
  if (cadence === 'once') {
    if (coversTo === null) throw invalid('a one-time cost needs its last day');
    if (daysBetween(coversFrom, coversTo) > 366) throw invalid('a cost covers at most 366 days');
  } else if (
    !coversFrom.endsWith('-01') ||
    (coversTo !== null && monthRange(monthOf(coversTo)).to !== coversTo)
  ) {
    throw invalid('a monthly cost covers whole months');
  }
  const note = input.note?.trim() || null;
  if (note && note.length > 500) throw invalid('the note is too long');
  return { ...input, amount: money(cents(amount)), note };
}

async function readTypes(tx: CoreTx, orgId: string): Promise<CostType[]> {
  const [row] = await tx
    .select({ costTypes: finCostTypeSettings.costTypes })
    .from(finCostTypeSettings)
    .where(eq(finCostTypeSettings.orgId, orgId))
    .limit(1);
  const stored = (row?.costTypes as CostType[] | null) ?? DEFAULT_COST_TYPES;
  return stored.map(inOrder);
}

/** jsonb reorders keys; one fixed order keeps comparing two lists as text honest. */
const inOrder = ({ id, label, kind, enabled }: CostType): CostType => ({
  id,
  label,
  kind,
  enabled,
});

async function closedMonths(tx: CoreTx, orgId: string): Promise<string[]> {
  const rows = await tx
    .select({ period: posPeriodLocks.period })
    .from(posPeriodLocks)
    .where(eq(posPeriodLocks.orgId, orgId));
  return rows.map((row) => row.period);
}

async function readCost(tx: CoreTx, orgId: string, id: string): Promise<FinCost> {
  const [row] = await tx
    .select()
    .from(finCosts)
    .where(and(eq(finCosts.orgId, orgId), eq(finCosts.id, id)))
    .limit(1);
  if (!row) throw new CostError('cost not found', 'not_found');
  return row;
}

const kindOf = (types: readonly CostType[], typeId: string) =>
  types.find((type) => type.id === typeId)?.kind ?? 'variable';

function counted(
  cost: Pick<FinCost, 'typeId' | 'cadence' | 'amount' | 'coversFrom' | 'coversTo'>,
  types: readonly CostType[],
): CountedCost {
  return {
    amountCents: cents(cost.amount),
    cadence: cost.cadence,
    coversFrom: cost.coversFrom,
    coversTo: cost.coversTo,
    typeId: cost.typeId,
    kind: kindOf(types, cost.typeId),
  };
}

function refuseClosedMonth(
  before: CountedCost | null,
  after: CountedCost | null,
  months: readonly string[],
) {
  const month = closedMonthChanged(before, after, months);
  if (month) throw new CostError(`the month ${month} is closed`, 'period_locked', month);
}

const editable = (row: FinCost): CostInput => ({
  typeId: row.typeId,
  cadence: row.cadence,
  amount: Number(row.amount),
  coversFrom: row.coversFrom,
  coversTo: row.coversTo,
  note: row.note,
});

function toView(row: FinCost, countedCents: number): CostView {
  return {
    ...editable(row),
    id: row.id,
    currency: row.currency,
    counted: money(countedCents),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    voidedAt: row.voidedAt?.toISOString() ?? null,
  };
}

/** The cost as the numeric column stores it. */
const storedValues = (cost: CostInput) => ({
  ...cost,
  amount: minorToDecimal(decimalToMinor(cost.amount)),
});

function requireUsableType(types: readonly CostType[], typeId: string) {
  if (!types.some((type) => type.id === typeId && type.enabled))
    throw new CostError('unknown or switched-off cost type', 'invalid_cost');
}

export async function createCost(
  ctx: CoreCtx,
  input: CostInput,
  actor: CostActor,
): Promise<{ id: string }> {
  const cost = checkCost(input);
  return withOrgCore(ctx, async (tx) => {
    // Closing a month takes the same lock, so no month closes between the check and the write.
    await lockStockWrite(tx, ctx);
    const types = await readTypes(tx, ctx.tenantId);
    requireUsableType(types, cost.typeId);
    const values = storedValues(cost);
    refuseClosedMonth(null, counted(values, types), await closedMonths(tx, ctx.tenantId));
    const [settings] = await tx
      .select({ currency: finSettings.currency })
      .from(finSettings)
      .where(eq(finSettings.orgId, ctx.tenantId))
      .limit(1);
    const [row] = await tx
      .insert(finCosts)
      .values({
        ...values,
        orgId: ctx.tenantId,
        currency: settings?.currency ?? DEFAULT_FINANCE_CURRENCY,
        createdBy: actor.id,
      })
      .returning({ id: finCosts.id });
    await recordAuditInTx(tx, ctx, {
      refType: 'fin_cost',
      refId: row.id,
      op: 'create',
      changes: computeChanges({}, storedValues(cost), TRACKED),
      actor,
    });
    return row;
  });
}

export async function updateCost(
  ctx: CoreCtx,
  id: string,
  patch: Partial<CostInput>,
  expectedUpdatedAt: Date,
  actor: CostActor,
): Promise<{ id: string }> {
  return withOrgCore(ctx, async (tx) => {
    await lockStockWrite(tx, ctx);
    const before = await readCost(tx, ctx.tenantId, id);
    if (before.voidedAt || before.updatedAt.getTime() !== expectedUpdatedAt.getTime())
      throw new CostError('the cost changed since it was loaded', 'stale');
    const previous = editable(before);
    const next = checkCost({ ...previous, ...patch });
    const types = await readTypes(tx, ctx.tenantId);
    if (next.typeId !== previous.typeId) requireUsableType(types, next.typeId);
    const values = storedValues(next);
    refuseClosedMonth(
      counted(before, types),
      counted(values, types),
      await closedMonths(tx, ctx.tenantId),
    );
    const changes = computeChanges(storedValues(previous), storedValues(next), TRACKED);
    if (changes.length === 0) return { id };
    const [row] = await tx
      .update(finCosts)
      .set({ ...values, updatedAt: nextWriteTimestamp(finCosts.updatedAt) })
      .where(
        and(
          eq(finCosts.orgId, ctx.tenantId),
          eq(finCosts.id, id),
          isNull(finCosts.voidedAt),
          staleGuard(finCosts.updatedAt, expectedUpdatedAt),
        ),
      )
      .returning({ id: finCosts.id });
    if (!row) throw new CostError('the cost changed since it was loaded', 'stale');
    await recordAuditInTx(tx, ctx, { refType: 'fin_cost', refId: id, changes, actor });
    return row;
  });
}

/** Removing keeps the row. Removing it twice changes nothing. */
export async function voidCost(ctx: CoreCtx, id: string, actor: CostActor): Promise<void> {
  await withOrgCore(ctx, async (tx) => {
    await lockStockWrite(tx, ctx);
    const before = await readCost(tx, ctx.tenantId, id);
    if (before.voidedAt) return;
    const types = await readTypes(tx, ctx.tenantId);
    refuseClosedMonth(counted(before, types), null, await closedMonths(tx, ctx.tenantId));
    await tx
      .update(finCosts)
      .set({
        voidedAt: sql`now()`,
        voidedBy: actor.id,
        updatedAt: nextWriteTimestamp(finCosts.updatedAt),
      })
      .where(and(eq(finCosts.orgId, ctx.tenantId), eq(finCosts.id, id)));
    await recordAuditInTx(tx, ctx, {
      refType: 'fin_cost',
      refId: id,
      op: 'void',
      changes: [{ field: 'removed', label: 'removed', old: false, new: true }],
      actor,
    });
  });
}

export async function costHistory(ctx: CoreCtx, id: string) {
  await withOrgCore(ctx, (tx) => readCost(tx, ctx.tenantId, id));
  return listEntityTimeline(ctx, 'fin_cost', id);
}

export type CostTypeInput = Omit<CostType, 'id'> & { id?: string };

/** Replaces the whole list, if it is still the `loaded` one. A type with costs, removed ones included, can only be switched off. */
export async function saveCostTypes(
  ctx: CoreCtx,
  loaded: readonly CostType[],
  input: readonly CostTypeInput[],
  actor: CostActor,
): Promise<CostType[]> {
  return withOrgCore(ctx, async (tx) => {
    await lockStockWrite(tx, ctx);
    const before = await readTypes(tx, ctx.tenantId);
    if (JSON.stringify(before) !== JSON.stringify(loaded.map(inOrder)))
      throw new CostError('the cost types changed in the meantime', 'stale');
    const known = new Set([...before, ...DEFAULT_COST_TYPES].map((type) => type.id));
    const next = input.map(({ id, label, kind, enabled }): CostType => {
      if (id !== undefined && !known.has(id))
        throw new CostError('unknown cost type', 'invalid_types');
      const type = { id: id ?? crypto.randomUUID(), label: label.trim(), kind, enabled };
      if (type.label.length > 60 || (!type.label && !isBuiltInCostType(type.id)))
        throw new CostError('a cost type needs a name of up to 60 characters', 'invalid_types');
      return type;
    });
    if (next.length === 0 || next.length > 40 || new Set(next.map((t) => t.id)).size < next.length)
      throw new CostError('the list of cost types is not valid', 'invalid_types');

    const costs = await tx.select().from(finCosts).where(eq(finCosts.orgId, ctx.tenantId));
    if (costs.some((cost) => !next.some((type) => type.id === cost.typeId)))
      throw new CostError('a cost type in use can be switched off, not removed', 'type_in_use');
    const months = await closedMonths(tx, ctx.tenantId);
    for (const cost of costs)
      if (!cost.voidedAt) refuseClosedMonth(counted(cost, before), counted(cost, next), months);

    if (JSON.stringify(before) === JSON.stringify(next)) return next;
    await tx
      .insert(finCostTypeSettings)
      .values({ orgId: ctx.tenantId, costTypes: next })
      .onConflictDoUpdate({ target: finCostTypeSettings.orgId, set: { costTypes: next } });
    await recordAuditInTx(tx, ctx, {
      refType: 'fin_cost_types',
      refId: ctx.tenantId,
      changes: [{ field: 'costTypes', label: 'costTypes', old: before, new: next }],
      actor,
    });
    return next;
  });
}

async function readSource(tx: CoreTx, orgId: string): Promise<SourceEntry[]> {
  const [row] = await tx
    .select({ salesSource: finSalesSourceSettings.salesSource })
    .from(finSalesSourceSettings)
    .where(eq(finSalesSourceSettings.orgId, orgId))
    .limit(1);
  return readSalesSource(row?.salesSource);
}

export interface SalesSourceInput {
  source: SalesSource;
  /** 'YYYY-MM', at most the next month. */
  from: string;
  /** The list the person saw. */
  expected: readonly SourceEntry[];
}

/** Takes the sales of the result from the till or the invoices, from a month on. */
export async function setSalesSource(
  ctx: CoreCtx,
  { source, from, expected }: SalesSourceInput,
  tillOn: boolean,
  actor: CostActor,
): Promise<SourceEntry[]> {
  return withOrgCore(ctx, async (tx) => {
    // Closing a month takes the same lock, so no month closes between the check and the write.
    await lockStockWrite(tx, ctx);
    const [row] = await tx
      .select({ taxRate: finSettings.taxRate, timezone: finSettings.timezone })
      .from(finSettings)
      .where(eq(finSettings.orgId, ctx.tenantId))
      .limit(1);
    const settings = row ?? DEFAULT_FIN_SETTINGS;
    const thisMonth = monthOf(instantDateKey(new Date(), settings.timezone));
    if (!isMonth(from) || from > monthOf(dateKeyAddMonths(`${thisMonth}-01`, 1)!))
      throw new CostError('the first month can be the next month at most', 'invalid_source');
    if (source === 'till' && !tillOn) throw new CostError('the till is switched off', 'till_off');

    const before = await readSource(tx, ctx.tenantId);
    if (JSON.stringify(before) !== JSON.stringify(expected))
      throw new CostError('the source of sales changed in the meantime', 'stale');
    const next = chooseSource(before, source, from, Number(settings.taxRate));
    const month = closedMonthSwitched(before, next, await closedMonths(tx, ctx.tenantId));
    if (month) throw new CostError(`the month ${month} is closed`, 'period_locked', month);

    if (JSON.stringify(before) === JSON.stringify(next)) return next;
    const salesSource = next.length > 0 ? next : null;
    await tx
      .insert(finSalesSourceSettings)
      .values({ orgId: ctx.tenantId, salesSource })
      .onConflictDoUpdate({ target: finSalesSourceSettings.orgId, set: { salesSource } });
    await recordAuditInTx(tx, ctx, {
      refType: 'fin_sales_source',
      refId: ctx.tenantId,
      changes: [{ field: 'salesSource', label: 'salesSource', old: before, new: next }],
      actor,
    });
    return next;
  });
}

async function readWindow(ctx: CoreCtx, window: DayRange) {
  return withOrgCore(ctx, async (tx) => {
    const types = await readTypes(tx, ctx.tenantId);
    const salesSource = await readSource(tx, ctx.tenantId);
    const rows = await tx
      .select()
      .from(finCosts)
      .where(
        and(
          eq(finCosts.orgId, ctx.tenantId),
          lte(finCosts.coversFrom, window.to),
          or(isNull(finCosts.coversTo), gte(finCosts.coversTo, window.from)),
        ),
      )
      .orderBy(asc(finCosts.coversFrom), asc(finCosts.createdAt), asc(finCosts.id));
    return { types, salesSource, rows };
  });
}

/** The records that touch the picked days, removed ones marked. */
export async function listCosts(ctx: CoreCtx, window: DayRange): Promise<CostView[]> {
  return (await costsForPeriod(ctx, window)).costs;
}

/** The recorded costs of the picked days and what of them counts up to today. */
async function costsForPeriod(ctx: CoreCtx, window: DayRange) {
  const settings = await getFinSettings(ctx);
  const today = instantDateKey(new Date(), settings.timezone);
  const { types, salesSource, rows } = await readWindow(ctx, window);
  const until = window.to < today ? window.to : today;
  const inResult = rows.filter((row) => !row.voidedAt && row.currency === settings.currency);
  const shares = new Map(
    inResult.map((row) => {
      const cost = counted(row, types);
      const now = until < window.from ? 0 : costInWindow(cost, window.from, until);
      return [row.id, { now, later: costInWindow(cost, window.from, window.to) - now }] as const;
    }),
  );
  return {
    settings,
    today,
    types,
    salesSource,
    inResult,
    shares,
    costs: rows.map((row) => toView(row, shares.get(row.id)?.now ?? 0)),
  };
}

/** What one part of the window adds. Each source fills its own counts. */
const NOTHING = {
  net: 0,
  tax: 0,
  otherInvoiceCurrencies: [] as string[],
  unlinkedTillSales: 0,
  voidedTillSales: 0,
  cancelledTillSales: 0,
  otherCurrencyTillSales: 0,
  unlinkedInvoices: 0,
};

export async function resultForPeriod(
  ctx: CoreCtx,
  window: DayRange,
  kind: OrgKind | null | undefined,
  moduleStates: ModuleStates,
) {
  const { settings, today, types, salesSource, inResult, shares, costs } = await costsForPeriod(
    ctx,
    window,
  );
  const { currency, timezone } = settings;
  // The same instants as the Finances overview, so both pages show the same sales.
  const instants = (days: DayRange) =>
    resolvePeriodWindow({ from: days.from, to: days.to, bucket: 'month' }, timezone);
  const parts = cutWindow(salesSource, window);
  const tillOn = effectiveModuleEnabled(kind, moduleStates, 'pos');
  const hasTill = parts.some((part) => part.source === 'till');
  // The whole window gives the materials, and with one source of invoices the sales as well.
  const whole = financeSummary(ctx, instants(window), kind, moduleStates);
  const partSales = async (part: SourcePart): Promise<typeof NOTHING> => {
    const period = instants(part);
    const [from, to] = [period.from!, period.to!];
    if (part.source === 'till')
      return tillOn
        ? { ...NOTHING, ...(await tillSales(ctx, from, to, currency, part.taxRate!)) }
        : NOTHING;
    const [invoiced, checks] = await Promise.all([
      parts.length === 1 ? whole : financeSummary(ctx, period, kind, moduleStates),
      salesChecks(ctx, from, to, currency),
    ]);
    return { ...NOTHING, net: invoiced.totalNet, tax: invoiced.totalTax, ...checks };
  };
  const [summary, span, sales] = await Promise.all([
    whole,
    financeDataSpan(ctx, timezone),
    Promise.all(parts.map(partSales)),
  ]);

  const sum = (values: Iterable<number>) => [...values].reduce((total, value) => total + value, 0);
  const typeTotals = types
    .map((type) => ({
      ...type,
      amount: sum(inResult.filter((c) => c.typeId === type.id).map((c) => shares.get(c.id)!.now)),
    }))
    .filter((type) => type.amount > 0);
  const totalOf = (wanted: CostType['kind']) =>
    sum(typeTotals.filter((type) => type.kind === wanted).map((type) => type.amount));
  const fixed = totalOf('fixed');
  const variable = totalOf('variable');

  const total = (key: Exclude<keyof typeof NOTHING, 'otherInvoiceCurrencies'>) =>
    sum(sales.map((part) => part[key]));
  const net = total('net');
  const tax = total('tax');
  /** Nothing to show: not started yet, the till is off, or Finances holds no invoice at all. */
  const state = () => {
    if (window.from > today) return 'future' as const;
    if (hasTill && !tillOn) return 'till_off' as const;
    if (parts.some((part) => part.source === 'invoices') && !span.min)
      return 'no_sales_source' as const;
    return 'ready' as const;
  };

  return {
    ...window,
    today,
    timezone,
    currency,
    state: state(),
    /** Where the sales of these days come from, part by part. */
    parts,
    /** Every choice, for the form. Empty = invoices for every month. */
    salesSource,
    tillOn,
    /** What a till chosen now would use as the tax inside its prices. */
    taxRate: settings.taxRate,
    sales: net,
    tax,
    /** null = Stock is off, so materials are not counted. */
    materials: effectiveModuleEnabled(kind, moduleStates, 'stock') ? summary.totalCogs : null,
    fixed: money(fixed),
    variable: money(variable),
    result: money(cents(netAfterDeductions(net, tax, summary.totalCogs)) - fixed - variable),
    stillToCome: money(sum([...shares.values()].map((share) => share.later))),
    byType: typeTotals.map((type) => ({ ...type, amount: money(type.amount) })),
    coverage: types
      .filter((type) => type.enabled && type.id !== OTHER_COST_TYPE)
      .map(({ id, label }) => ({
        id,
        label,
        days: coveredDays(
          inResult.filter((cost) => cost.typeId === id),
          window.from,
          window.to,
        ),
      })),
    days: daysBetween(window.from, window.to),
    otherInvoiceCurrencies: [
      ...new Set(sales.flatMap((part) => part.otherInvoiceCurrencies)),
    ].sort(),
    unlinkedTillSales: total('unlinkedTillSales'),
    voidedTillSales: total('voidedTillSales'),
    cancelledTillSales: total('cancelledTillSales'),
    otherCurrencyTillSales: total('otherCurrencyTillSales'),
    unlinkedInvoices: total('unlinkedInvoices'),
    types,
    costs,
  };
}

export type FinanceResult = Awaited<ReturnType<typeof resultForPeriod>>;

/** What the sales figure may hide: other invoice currencies, and till sales it does not follow. */
async function salesChecks(ctx: CoreCtx, from: string, to: string, currency: string) {
  return withOrgCore(ctx, async (tx) => {
    const [row] = (await tx.execute(sql`
      select
        (select coalesce(array_agg(distinct i.currency order by i.currency), '{}')
           from fin_invoices i
          where i.org_id = current_setting('app.current_org_id', true) and not i.shadowed
            and i.status is distinct from 'void' and i.currency <> ${currency}
            and i.issued_at >= ${from} and i.issued_at < ${to}) as "otherInvoiceCurrencies",
        (select count(*)::int from pos_tickets t
          where t.org_id = current_setting('app.current_org_id', true) and t.status <> 'void'
            and coalesce(t.invoice_provider_ref, '') = ''
            and t.submitted_at >= ${from} and t.submitted_at < ${to}) as "unlinkedTillSales",
        (select count(*)::int from pos_tickets t
          where t.org_id = current_setting('app.current_org_id', true)
            and t.voided_at >= ${from} and t.voided_at < ${to}) as "voidedTillSales"
    `)) as unknown as Array<{
      otherInvoiceCurrencies: string[];
      unlinkedTillSales: number;
      voidedTillSales: number;
    }>;
    return row;
  });
}
