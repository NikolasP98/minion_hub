import { decimalToMinor, decimalToMinorExact, decimalToNumber } from '$lib/money/decimal';
import { z } from 'zod';
import { binKey, round4 } from './stock.logic';
import type { RecipePrompt } from './stock-accruals.service';

const common = {
  ticketLineId: z.uuid().optional(),
  choices: z
    .array(
      z.strictObject({
        parentItemId: z.uuid(),
        group: z.string().min(1).max(260),
        childItemId: z.uuid().nullable(),
      }),
    )
    .max(100)
    .optional(),
};
export const correctionTarget = z.union([
  z.strictObject({ mode: z.literal('in_place'), toProductId: z.uuid(), ...common }),
  z.strictObject({ mode: z.literal('in_place'), toEventTypeId: z.uuid(), ...common }),
  z.strictObject({ mode: z.literal('adopt'), replacementBookingId: z.uuid(), ...common }),
]);
export type BookingCorrectionTarget = z.infer<typeof correctionTarget>;

type Refusal =
  | 'not_found'
  | 'forbidden'
  | 'stale_preview'
  | 'already_corrected'
  | 'key_reuse'
  | 'period_locked'
  | 'record_locked'
  | 'needs_manager'
  | 'negative_stock'
  | 'choice_required'
  | 'line_not_linkable'
  | 'same_service'
  | 'replacement_not_eligible'
  | 'price_change_not_allowed'
  | 'manual_review';

export class BookingCorrectionError extends Error {
  constructor(
    readonly code: Refusal,
    readonly detail: Record<string, string | number> = {},
    readonly recipePrompts: RecipePrompt[] = [],
  ) {
    super(code);
    this.name = 'BookingCorrectionError';
  }
}

type FrozenLine = { qty: string; unitPrice: string; discount: string; total: string };

/** Never build a new amount. The target price can only corroborate the frozen sale's charge basis. */
export function admitCorrectionPrice(input: {
  alreadyTarget: boolean;
  line: FrozenLine;
  targetUnitPrice: string | null;
}) {
  const { qty, unitPrice, discount, total } = input.line;
  let chargedUnit: bigint;
  try {
    chargedUnit = decimalToMinor(unitPrice);
    const off = decimalToMinorExact(discount);
    const chargedTotal = decimalToMinorExact(total);
    if (
      decimalToNumber(qty) !== 1 ||
      chargedTotal < 0n ||
      off < 0n ||
      chargedUnit - off !== chargedTotal
    )
      throw new BookingCorrectionError('manual_review');
  } catch {
    throw new BookingCorrectionError('manual_review');
  }
  // The intended service was already sold. Its price/discount can be historical
  // or negotiated, so do not consult the catalog at all on this branch.
  if (!input.alreadyTarget) {
    try {
      if (input.targetUnitPrice === null || decimalToMinor(input.targetUnitPrice) !== chargedUnit)
        throw new BookingCorrectionError('price_change_not_allowed');
    } catch {
      throw new BookingCorrectionError('price_change_not_allowed');
    }
  }
  return { unitPrice, discount, total };
}

export function correctionWindow(start: Date, now: Date, hours: number): boolean {
  const age = now.getTime() - start.getTime();
  return age >= 0 && age <= hours * 3_600_000;
}

export type CorrectionQty = { itemId: string; warehouseId: string; qty: string };
type KnownIssue = { id: string; quantities: CorrectionQty[] };

export function equalCorrectionQuantities(a: CorrectionQty[], b: CorrectionQty[]): boolean {
  const grouped = (rows: CorrectionQty[]) => {
    const out = new Map<string, number>();
    for (const row of rows) {
      const key = binKey(row.itemId, row.warehouseId);
      out.set(key, round4((out.get(key) ?? 0) + Number(row.qty)));
    }
    return out;
  };
  const left = grouped(a);
  const right = grouped(b);
  return left.size === right.size && [...left].every(([key, qty]) => qty === right.get(key));
}

/** Compare only sources the caller already proved are exact, exclusive booking-owned movements. */
export function planCorrectionStock(input: {
  mode: BookingCorrectionTarget['mode'];
  completed: boolean;
  original: KnownIssue | null;
  replacement: KnownIssue | null;
  recipe: CorrectionQty[];
}) {
  const { mode, completed, original, replacement, recipe } = input;
  const plan = {
    reverse: null as string | null,
    issue: false,
    retain: null as string | null,
    reserve: false,
  };
  if (!completed) {
    if (mode !== 'in_place' || original || replacement)
      throw new BookingCorrectionError('manual_review');
    return { ...plan, reserve: true };
  }
  if (mode === 'in_place') {
    if (original && equalCorrectionQuantities(original.quantities, recipe))
      return { ...plan, retain: original.id };
  } else if (replacement && !equalCorrectionQuantities(replacement.quantities, recipe)) {
    throw new BookingCorrectionError('manual_review');
  }
  return {
    ...plan,
    reverse: original?.id ?? null,
    retain: replacement?.id ?? null,
    issue: !replacement && recipe.length > 0,
  };
}
