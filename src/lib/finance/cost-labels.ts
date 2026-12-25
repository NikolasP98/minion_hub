import * as m from '$lib/paraglide/messages';
import { formatDate, formatPercent } from '$lib/utils/format';
import type { CostType } from './cost-types';
import type { MonthSource } from './sales-source';

const BUILT_IN: Record<string, () => string> = {
  rent: m.fin_costs_type_rent,
  salaries: m.fin_costs_type_salaries,
  electricity: m.fin_costs_type_electricity,
  water: m.fin_costs_type_water,
  other: m.fin_costs_type_other,
};

/** The name of a cost type; a built-in type without its own name uses the translated one. */
export const costTypeName = (type: Pick<CostType, 'id' | 'label'>): string =>
  type.label || (BUILT_IN[type.id]?.() ?? type.id);

const format = (day: string, options: Intl.DateTimeFormatOptions) =>
  formatDate(`${day}T00:00:00Z`, { ...options, timeZone: 'UTC' });

/** '2026-03-12' → 12 Mar 2026, in the reader's language and without shifting the day. */
export const dayLabel = (day: string) =>
  format(day, { day: 'numeric', month: 'short', year: 'numeric' });

/** Any day of the month → March 2026. */
export const monthLabel = (day: string) => format(day, { month: 'long', year: 'numeric' });

/** Invoices, or the till with the tax rate that counts for it. */
export const sourceName = ({ source, taxRate }: MonthSource) =>
  source === 'till'
    ? m.fin_source_till_rate({ rate: formatPercent(taxRate!, { decimals: 2 }) })
    : m.fin_source_invoices();
