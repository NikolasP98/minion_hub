import { env } from '$env/dynamic/private';

/** Explicit organization IDs only, so Finances > Result is off everywhere by default (spec 214). */
export function costsResultEnabled(orgId: string | null | undefined): boolean {
  return (
    !!orgId &&
    orgId !== '*' &&
    (env.HUB_COSTS_RESULT_214_ORG_IDS ?? '').split(',').some((id) => id.trim() === orgId)
  );
}
