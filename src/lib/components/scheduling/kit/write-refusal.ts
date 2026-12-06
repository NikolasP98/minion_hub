import * as m from '$lib/paraglide/messages';

/** Refusal codes the booking write routes send in `code` or `error`. */
const CODES: Record<string, () => string> = {
  conflict: m.sched_detail_conflict,
  referenced: m.sched_detail_service_remove_blocked,
  last_service: m.sched_visit_last_service,
};

/** Rule 7, client half: a refused write becomes one localised sentence, never a status number. */
export function refusalMessage(status: number, body: unknown): string {
  const availability = availabilityRefusalMessage(status, body);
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

/** Keep permission, missing record, and module-off refusals distinct. */
export function availabilityRefusalMessage(status: number, body: unknown): string | undefined {
  if (status === 403) return m.no_permission();
  if (isDisabledModuleRefusal(status, body)) return m.sched_write_module_disabled();
  if (status === 404) return m.sched_detail_not_found();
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
