import { ApiError } from '$lib/api/fetch-json';
import * as m from '$lib/paraglide/messages';
import { monthLabel } from './cost-labels';

/** What a refused or unconfirmed cost change means for the person who made it. */
export function costErrorText(cause: unknown): { text: string; unknown: boolean } {
  const said = (text: string) => ({ text, unknown: false });
  if (!(cause instanceof ApiError) || ['network', 'unavailable', 'unexpected'].includes(cause.kind))
    return { text: m.fin_costs_error_unknown(), unknown: true };
  const { code, month } = (cause.details ?? {}) as { code?: string; month?: string };
  if (code === 'period_locked' && month)
    return said(m.fin_costs_error_locked({ month: monthLabel(`${month}-01`) }));
  if (code === 'type_in_use') return said(m.fin_costs_error_type_in_use());
  if (cause.kind === 'conflict' || cause.status === 404) return said(m.fin_costs_error_stale());
  if (cause.kind === 'forbidden') return said(m.fin_costs_error_forbidden());
  return said(m.fin_costs_error_invalid());
}
