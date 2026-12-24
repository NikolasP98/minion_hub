import * as m from '$lib/paraglide/messages';
import { dateKeyAddDays, instantDateKey } from '$lib/time/zoned';
import { formatDate, formatTime } from '$lib/utils/format';

/** "Thursday 24 December" for a `YYYY-MM-DD` day. */
export const dayInWords = (day: string) =>
  formatDate(`${day}T12:00:00Z`, {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    timeZone: 'UTC',
  });

/** "Today at 15:00", "Tomorrow at 15:00", "Thu, 24 Dec at 15:00". */
export function whenInWords(iso: string, timeZone: string, today: string): string {
  const day = instantDateKey(new Date(iso), timeZone);
  const label =
    day === today
      ? m.common_today()
      : day === dateKeyAddDays(today, 1)
        ? m.journey_tomorrow()
        : formatDate(iso, { weekday: 'short', day: 'numeric', month: 'short', timeZone });
  return m.journey_when({ day: label, time: formatTime(iso, timeZone) });
}
