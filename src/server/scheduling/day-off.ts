import type { ResourceAvailability } from './slots';
import { zonedDateKey } from './tz';

/**
 * First and last local date a window touches, buffers included, across the
 * resources' own time zones. Slot search and booking both read days off for
 * this span: a UTC date misses the local day once the two differ (20:00 in Lima
 * is already tomorrow in UTC). `resources` must not be empty.
 */
export function localDateSpan(
  resources: readonly Pick<ResourceAvailability, 'timezone'>[],
  start: Date,
  end: Date,
  buffers: { beforeBuffer: number; afterBuffer: number },
): [first: string, last: string] {
  const from = new Date(start.getTime() - buffers.beforeBuffer * 60_000);
  const to = new Date(end.getTime() + buffers.afterBuffer * 60_000);
  const dates = resources
    .flatMap((r) => [zonedDateKey(from, r.timezone), zonedDateKey(to, r.timezone)])
    .sort();
  return [dates[0], dates[dates.length - 1]];
}

/**
 * HR days off must replace dated working hours, not just weekly hours: the slot
 * engine combines dated rules and skips empty intervals, so appending an empty
 * rule alone would leave a competing working interval bookable. Other dates
 * retain their overrides. Regression: scheduling-bookings.assistant.test.ts.
 */
export function applyDayOffOverrides(
  availability: ResourceAvailability[],
  dayOff: ReadonlyMap<string, readonly string[]>,
): void {
  for (const resource of availability) {
    const dates = new Set(dayOff.get(resource.resourceId) ?? []);
    resource.rules = resource.rules.filter((rule) => !rule.date || !dates.has(rule.date));
    for (const date of dates)
      resource.rules.push({ days: [], startTime: '00:00', endTime: '00:00', date });
  }
}
