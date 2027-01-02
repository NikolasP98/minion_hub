/**
 * Pure payload math for the consumption confirmation dialog
 * (`ConsumptionConfirmDialog.svelte`).
 *
 * Every row carries BOTH quantities: `expected` — the service's default
 * consumption (`stk_consumption.qtyPerUnit`, or the already-accrued
 * `stk_accruals.qtyConsumption`) — and `actual`, what the user confirms was
 * really used. Expected stays on the accrual row server-side, actual becomes
 * the stock entry, so variance analysis has both numbers.
 */

import * as m from '$lib/paraglide/messages';
import { formatNumber } from '$lib/utils/format';

export type ConsumptionCheckpoint = {
  countId: string;
  humanId: string;
  countedAt: string;
  timeZone: string;
};

export type ConsumptionRow = {
  /** Which visit member this row belongs to — a merged visit's dialog loads
   *  every member's rows into one list. */
  bookingId: string;
  itemId: string;
  itemName: string;
  /** Stock UOM (bottle, box…). */
  uom: string;
  /** Consumption UOM (ml, unit…) when the item is measured finer than stock. */
  consumptionUom: string | null;
  unitsPerStockUom: number | null;
  subunitsPerStockUom: number | null;
  diagramEnabled: boolean;
  /** Default / accrued expectation — the reference, never edited. */
  expected: number;
  /** What the user confirms was consumed, in the consumption UOM. */
  actual: number;
  checkpoint?: ConsumptionCheckpoint;
  /** The warehouse the completion takes it from (null when the server did not say). */
  warehouseId?: string | null;
};

export type CompletionLine = { itemId: string; qty: number; qtyConsumption: number };

/** `POST …/bookings/[id]/complete` response (both the POS and scheduling paths). */
export type CompleteResult = {
  ok: boolean;
  /** Only for people with stock access, like `code` below. */
  entryId?: string | null;
  stockWarning: { code?: string; message: string } | null;
  /** Every service short of a supply; `stockWarning` is the first. `items`: what was left is
   *  deducted and the rest is flagged. `draft`: an older draft that still cannot post. */
  stockWarnings?: {
    bookingId: string;
    code?: string;
    message: string;
    items?: ShortageItem[];
    draft?: boolean;
  }[];
};

/** One supply a completed service was short of, in the unit staff use. */
export type ShortageItem = {
  itemName: string;
  unit: string;
  needed: number;
  left: number;
  deducted: number;
  missing: number;
};

/** A quantity to read: 4 places, but a smaller amount keeps its digits instead of showing 0. */
export const shortageQty = (n: number): string =>
  formatNumber(
    n,
    n && Math.abs(n) < 0.0001 ? { maximumSignificantDigits: 2 } : { maximumFractionDigits: 4 },
  );

/** "Vial: needs 3 unit, 2 left. 2 deducted, 1 missing." for each short supply. */
export function shortageItemsText(items: readonly ShortageItem[]): string {
  return items
    .map((i) =>
      m.sched_stock_short_item({
        item: i.itemName,
        needed: shortageQty(i.needed),
        left: shortageQty(i.left),
        deducted: shortageQty(i.deducted),
        missing: shortageQty(i.missing),
        unit: i.unit,
      }),
    )
    .join(' ');
}

/** What a screen still has to say after a completion. Null when every service was only short: the
 *  appointment itself carries that (`stockShortages`) until a person closes it. */
export function stockNoteOf(result: CompleteResult): string | null {
  const flagged =
    result.stockWarnings?.length && result.stockWarnings.every((w) => w.items && !w.draft);
  return flagged ? null : (result.stockWarning?.message ?? null);
}

/** Consumption UOM → stock UOM (10 ml out of a 50 ml bottle = 0.2 bottles). */
export function stockQty(unitsPerStockUom: number | null, qtyConsumption: number): number {
  return unitsPerStockUom ? qtyConsumption / unitsPerStockUom : qtyConsumption;
}

/**
 * The `lines` body for `POST …/bookings/[id]/complete`. A row dragged to zero
 * is dropped rather than rejected. No rows at all (stock off / read failed) is
 * `null` = "realize the open accruals as-is"; rows that were all dragged to
 * zero is `[]` = "the user confirmed nothing was used" (releases the accruals).
 */
export function completionLines(rows: ConsumptionRow[]): CompletionLine[] | null {
  if (!rows.length) return null;
  return rows
    .filter((r) => r.actual > 0)
    .map((r) => ({
      itemId: r.itemId,
      qty: stockQty(r.unitsPerStockUom, r.actual),
      qtyConsumption: r.actual,
    }));
}

/**
 * Dialog rows = the member's open accruals plus its service's default map,
 * keyed by item, accrual winning — so a 0-default item is still asked for when
 * a sibling item accrued. Order: defaults first, then accrual-only extras.
 */
export function mergeConsumptionRows<T extends { itemId: string }>(
  accrualRows: T[],
  defaultRows: T[],
): T[] {
  const accrued = new Map(accrualRows.map((r) => [r.itemId, r]));
  const merged = defaultRows.map((d) => accrued.get(d.itemId) ?? d);
  const seen = new Set(defaultRows.map((d) => d.itemId));
  return [...merged, ...accrualRows.filter((a) => !seen.has(a.itemId))];
}

/**
 * `completionLines`, scoped to one visit member — the merged dialog's row
 * list carries every member's rows tagged with `bookingId`, so the split into
 * the one POST's `services` happens here, in one tested place, instead
 * of inline in the component.
 */
export function completionLinesFor(
  rows: ConsumptionRow[],
  bookingId: string,
): CompletionLine[] | null {
  return completionLines(rows.filter((r) => r.bookingId === bookingId));
}

/** 409 of `POST …/complete`; `bookingId` names the refused service of a visit. */
export type CompleteRefusal = {
  error?: string;
  bookingId?: string;
  message?: string;
};
