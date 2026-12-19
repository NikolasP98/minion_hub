/**
 * Where a link to one appointment goes: the calendar the viewer can open, with
 * `?booking=<id>` so its drawer opens on that appointment (both calendars read
 * it through `booking-deep-link.svelte.ts`).
 *
 * The scheduling calendar first; otherwise the POS calendar, which cashiers
 * hold without `scheduling:view` (owner 2026-09-20); otherwise `undefined`,
 * and the caller shows plain text instead of a link that would 403.
 */
import { canViewPath } from '$lib/access/can.svelte';

export function bookingHref(id: string): string | undefined {
  const param = `?booking=${encodeURIComponent(id)}`;
  if (canViewPath('/scheduling/calendar')) return `/scheduling/calendar${param}`;
  if (canViewPath('/pos/appointments')) return `/pos/appointments${param}`;
  return undefined;
}

/** A retired appointment has no standalone actionable drawer. Open the surviving visit's history. */
export function retiredServiceHref(survivingId: string, retiredId: string): string | undefined {
  const visit = bookingHref(survivingId);
  return visit ? `${visit}&retiredService=${encodeURIComponent(retiredId)}` : undefined;
}
