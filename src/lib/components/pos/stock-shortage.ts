import * as m from '$lib/paraglide/messages';

export interface SaleStockWarning {
  message: string;
  /** The movement that did leave, when one exists. */
  entryId?: string;
  items?: Array<{ itemName: string; requested: number; available: number; deducted?: number }>;
}

/** What a sale is missing, per item; null when the warning is not a shortage. */
export function shortageText(warning: SaleStockWarning | null): string | null {
  const items = warning?.items;
  // Without a movement nothing left, so a "deducted" there would be untrue.
  if (!items?.length || (!warning?.entryId && items.some((i) => i.deducted))) return null;
  return items
    .map(({ itemName, requested, deducted = 0 }) =>
      m.pos_stock_short_item({
        name: itemName,
        sold: requested,
        deducted,
        // Without float noise; rounding to 4 places would show a small amount as 0.
        missing: Math.round((requested - deducted) * 1e10) / 1e10,
      }),
    )
    .join('; ');
}

/** What a refused sale lacks, per item. */
export function shortfallItems(
  items: readonly { itemName: string; requested: number; available: number }[],
): string {
  return items
    .map(({ itemName, requested, available }) =>
      m.pos_stock_shortfall_item({ name: itemName, requested, available }),
    )
    .join('; ');
}

export function saleStockText(warning: SaleStockWarning): string {
  const items = shortageText(warning);
  return items ? m.pos_stock_short({ items }) : m.pos_stock_warning({ message: warning.message });
}
