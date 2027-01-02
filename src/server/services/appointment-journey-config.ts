import { env } from '$env/dynamic/private';

/** Organizations that see the appointment journey TEST page. Explicit ids only: no default, no wildcard. */
export function appointmentJourneyEnabled(orgId: string | null | undefined): boolean {
  if (!orgId) return false;
  return (env.HUB_APPOINTMENT_JOURNEY_ORG_IDS ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter((id) => id && id !== '*')
    .includes(orgId);
}
