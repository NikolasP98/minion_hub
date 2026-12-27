import { ApiError } from '$lib/api/fetch-json';
import * as m from '$lib/paraglide/messages';
import { monthLabel } from './cost-labels';

/** The words that differ per form; a cost is the default. */
const COST_WORDS = {
  unknown: m.fin_costs_error_unknown,
  locked: m.fin_costs_error_locked,
  invalid: m.fin_costs_error_invalid,
};
export const SOURCE_WORDS: typeof COST_WORDS = {
  unknown: m.fin_source_error_unknown,
  locked: m.fin_source_error_locked,
  invalid: m.fin_source_error_invalid,
};

/** What a refused or unconfirmed change means for the person who made it. */
export function costErrorText(
  cause: unknown,
  words = COST_WORDS,
): { text: string; unknown: boolean } {
  const said = (text: string) => ({ text, unknown: false });
  if (!(cause instanceof ApiError) || ['network', 'unavailable', 'unexpected'].includes(cause.kind))
    return { text: words.unknown(), unknown: true };
  const { code, month } = (cause.details ?? {}) as { code?: string; month?: string };
  if (code === 'period_locked' && month)
    return said(words.locked({ month: monthLabel(`${month}-01`) }));
  if (code === 'till_off') return said(m.fin_source_error_till_off());
  if (code === 'type_in_use') return said(m.fin_costs_error_type_in_use());
  if (cause.kind === 'conflict' || cause.status === 404) return said(m.fin_costs_error_stale());
  if (cause.kind === 'forbidden') return said(m.fin_costs_error_forbidden());
  return said(words.invalid());
}
