import { env } from '$env/dynamic/private';

/** Explicit organization IDs only. No default, wildcard or plan entitlement. */
export function bookingLifecycleOrgIds(): Set<string> {
  return new Set(
    (env.HUB_BOOKING_LIFECYCLE_134_ORG_IDS ?? '')
      .split(',')
      .map((id) => id.trim())
      .filter((id) => id && id !== '*'),
  );
}

export function bookingLifecycleEnabled(orgId: string): boolean {
  return bookingLifecycleOrgIds().has(orgId);
}
