import * as m from '$lib/paraglide/messages';

/** Refusal codes the booking write routes send in `code` or `error`. */
const CODES: Record<string, () => string> = {
  conflict: m.sched_detail_conflict,
  referenced: m.sched_detail_service_remove_blocked,
  last_service: m.sched_visit_last_service,
  duplicate_product: m.sched_visit_duplicate_product,
};

/** Rule 7, client half: a refused write becomes one localised sentence, never a status number. */
export function refusalMessage(status: number, body: unknown): string {
  if (status === 403) return m.no_permission();
  const b = body && typeof body === 'object' ? (body as { code?: unknown; error?: unknown }) : {};
  const fromCode = typeof b.code === 'string' ? CODES[b.code] : undefined;
  const fromError = typeof b.error === 'string' ? CODES[b.error] : undefined;
  return (fromCode ?? fromError ?? m.sched_write_failed)();
}

/** A refused reply's JSON body; a non-JSON or empty body becomes `null`. */
export const refusalBody = (res: Response): Promise<unknown> => res.json().catch(() => null);
