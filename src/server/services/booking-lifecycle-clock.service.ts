import { getCoreDb } from '$server/db/pg-client';
import { bookingDayCutoff } from '$lib/components/scheduling/booking-lifecycle';
import { schedulingTimeZone } from '$lib/components/scheduling/calendar-window';
import { listResources } from './scheduling.service';
import { markPastBookingsToClose } from './scheduling-bookings.service';
import { bookingLifecycleOrgIds } from './booking-lifecycle-config';

/** No DB handle is opened when the list is empty. Each enabled org is isolated. */
export async function runBookingLifecycleClock(now = new Date()) {
  const results: Array<{ orgId: string; changed: number; error?: string }> = [];
  for (const orgId of bookingLifecycleOrgIds()) {
    try {
      const ctx = { db: getCoreDb(), tenantId: orgId };
      const zone = schedulingTimeZone(await listResources(ctx));
      const cutoff = bookingDayCutoff(now, zone);
      if (!cutoff) throw new Error('cannot resolve calendar day');
      const changed = await markPastBookingsToClose(ctx, cutoff);
      results.push({ orgId, changed });
    } catch (err) {
      console.error(
        '[booking-lifecycle-clock] failed',
        orgId,
        err instanceof Error ? err.name : 'unknown',
      );
      results.push({ orgId, changed: 0, error: 'booking_lifecycle_clock_failed' });
    }
  }
  return results;
}
