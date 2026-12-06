import * as m from '$lib/paraglide/messages';

/** Refusal codes the booking write routes send in `code` or `error`. */
const CODES: Record<string, () => string> = {
  conflict: m.sched_detail_conflict,
  referenced: m.sched_detail_service_remove_blocked,
  last_service: m.sched_visit_last_service,
};

/** Rule 7, client half: a refused write becomes one localised sentence, never a status number. */
export function refusalMessage(status: number, body: unknown, endpoint?: string): string {
  const availability = availabilityRefusalMessage(status, body, endpoint);
  if (availability) return availability;
  const b = body && typeof body === 'object' ? (body as { code?: unknown; error?: unknown }) : {};
  const fromCode = typeof b.code === 'string' ? CODES[b.code] : undefined;
  const fromError = typeof b.error === 'string' ? CODES[b.error] : undefined;
  return (fromCode ?? fromError ?? m.sched_write_failed)();
}

/** A refused reply's JSON body; a non-JSON or empty body becomes `null`. */
export const refusalBody = (res: Response): Promise<unknown> => res.json().catch(() => null);

function isDisabledModuleRefusal(status: number, body: unknown): boolean {
  return (
    status === 404 &&
    Boolean(body && typeof body === 'object' && 'code' in body && body.code === 'module_disabled')
  );
}

/** The shared envelope intentionally does not identify which module refused.
 * POS booking routes can gate both modules, so their feedback must not guess. */
export function moduleOffRefusalMessage(
  status: number,
  body: unknown,
  endpoint?: string,
): string | undefined {
  if (!isDisabledModuleRefusal(status, body)) return;
  return endpoint?.startsWith('/api/pos/')
    ? m.sched_booking_module_disabled()
    : m.sched_write_module_disabled();
}

/** Keep permission, missing record, and module-off refusals distinct. */
export function availabilityRefusalMessage(
  status: number,
  body: unknown,
  endpoint?: string,
): string | undefined {
  if (status === 403) return m.no_permission();
  return (
    moduleOffRefusalMessage(status, body, endpoint) ??
    (status === 404 ? m.sched_detail_not_found() : undefined)
  );
}

export async function closureRefusalMessage(res: Response): Promise<string> {
  if (res.status === 403) return m.cal_closure_forbidden();
  return isDisabledModuleRefusal(res.status, await refusalBody(res))
    ? m.sched_write_module_disabled()
    : m.cal_closure_failed();
}

export async function reconfirmCloseRefusalMessage(res: Response): Promise<string> {
  if (res.status === 403) return m.sched_reconfirm_err_forbidden();
  if (isDisabledModuleRefusal(res.status, await refusalBody(res)))
    return m.sched_write_module_disabled();
  return res.status === 404 ? m.sched_reconfirm_err_not_found() : m.sched_reconfirm_err_generic();
}
