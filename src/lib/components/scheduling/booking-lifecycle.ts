import { instantDateKey, startOfZonedDate } from '$lib/time/zoned';

export const CLOCK_SOURCE_STATUSES = ['accepted', 'pending'] as const;
export const TO_CLOSE = 'to_close';
export const RETIRED_SERVICE_STATUS = 'retired_service';
export const BOOKING_MIDNIGHT_REASON = 'clock_local_midnight';
export const LIVE_BOOKING_STATUSES = [...CLOCK_SOURCE_STATUSES, TO_CLOSE] as const;

const clockSources = new Set<string>(CLOCK_SOURCE_STATUSES);
const liveStatuses = new Set<string>(LIVE_BOOKING_STATUSES);

export function isLiveBookingStatus(status: string): boolean {
  return liveStatuses.has(status);
}

/** The first instant of today in the same zone as the calendar. */
export function bookingDayCutoff(now: Date, timeZone: string): Date | null {
  const boundary = startOfZonedDate(instantDateKey(now, timeZone), timeZone);
  return boundary.ok ? boundary.instant : null;
}

/** Presentation only. A booking retains its real status for all mutations. */
export function calendarPresentationStatus(
  booking: { start: string; status: string },
  today: string,
  timeZone: string,
  enabled: boolean,
): string {
  if (!enabled || !clockSources.has(booking.status)) return booking.status;
  const start = new Date(booking.start);
  return !Number.isNaN(start.getTime()) && instantDateKey(start, timeZone) < today
    ? TO_CLOSE
    : booking.status;
}

type CalendarStatusBooking = Parameters<typeof calendarPresentationStatus>[0];

export function calendarBoxStatus(
  box: { statusLead: CalendarStatusBooking; members: readonly CalendarStatusBooking[] },
  today: string | undefined,
  timeZone: string,
): string {
  if (today === undefined) return box.statusLead.status;
  // A terminal service must not hide another service still awaiting closure.
  return box.members.some(
    (booking) => calendarPresentationStatus(booking, today, timeZone, true) === TO_CLOSE,
  )
    ? TO_CLOSE
    : box.statusLead.status;
}
