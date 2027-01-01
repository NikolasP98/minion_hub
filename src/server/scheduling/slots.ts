/**
 * Pure slot-computation engine — a faithful port of cal.diy's availability→slots
 * logic, adapted to the hub's data shapes. No DB, no IO: given a resource's
 * availability, its existing bookings, and an event type's knobs, it returns the
 * bookable slots in a date range. This is the heart of the scheduling module and
 * is exhaustively unit-tested (see slots.test.ts).
 *
 * Pipeline (mirrors §3 of the design spec):
 *   1. Clamp the search window by minimum-booking-notice + the rolling period.
 *   2. Expand each resource's weekly availability (and single-date overrides)
 *      across the window, in the resource's own timezone, into UTC free intervals.
 *   3. Subtract existing bookings padded by before/after buffers.
 *   4. Slice free intervals into `length`-minute slots stepping by
 *      `slotInterval ?? length`.
 *   5. Combine across resources: round-robin/single → union (slot free if ANY
 *      resource is free, tagged with who); collective → intersect (all free).
 */

import { zonedTimeToUtc, parseHmToMinutes, dateKeyDayOfWeek, zonedDateKey } from './tz';

export interface AvailabilityRule {
  /** Days of week this rule applies to (0=Sun..6=Sat). Ignored when `date` set. */
  days: number[];
  startTime: string; // 'HH:MM' wall-clock in the resource timezone
  endTime: string; // 'HH:MM'
  /** Single-date override 'YYYY-MM-DD'; null = weekly recurring. */
  date: string | null;
}

export interface ResourceAvailability {
  resourceId: string;
  timezone: string;
  rules: AvailabilityRule[];
}

export interface TimeWindow {
  start: Date;
  end: Date;
}

export interface BusyInterval extends TimeWindow {
  resourceId: string;
}

export interface SlotEventType {
  length: number; // minutes
  slotInterval?: number | null;
  beforeBuffer?: number; // minutes
  afterBuffer?: number; // minutes
  minimumBookingNotice?: number; // minutes
  periodType?: 'rolling' | 'unlimited';
  periodDays?: number | null;
  schedulingType?: 'round_robin' | 'collective' | null;
}

export interface ComputeSlotsInput {
  eventType: SlotEventType;
  resources: ResourceAvailability[];
  bookings: BusyInterval[];
  /** Organization-wide closures in absolute time, independent of service buffers. */
  closures?: readonly TimeWindow[];
  /** Inclusive UTC start of the range the caller wants slots for. */
  rangeStart: Date;
  /** Exclusive UTC end of the range. */
  rangeEnd: Date;
  /** "Now" — for minimum-booking-notice + rolling-period math. */
  now: Date;
  /** Optional per-service weekly windows. When present, a resource is only free
   *  where its availability AND a service window overlap (evaluated in the
   *  resource's own timezone). Empty/undefined = no service-level restriction. */
  serviceRules?: AvailabilityRule[];
  /** Preserve the working window's cadence when busy time removes part of it. */
  alignSlotStarts?: boolean;
}

export interface Slot {
  start: Date;
  end: Date;
  /** Resources free for this slot (≥1; round-robin picks one at booking time). */
  resourceIds: string[];
}

interface Interval {
  start: number; // ms
  end: number; // ms
}

const MS_PER_MIN = 60_000;
const MS_PER_DAY = 86_400_000;

/** Enumerate 'YYYY-MM-DD' keys from startKey to endKey inclusive (UTC date math). */
function dateKeysBetween(startKey: string, endKey: string): string[] {
  const keys: string[] = [];
  let t = Date.parse(`${startKey}T00:00:00Z`);
  const end = Date.parse(`${endKey}T00:00:00Z`);
  while (t <= end) {
    keys.push(new Date(t).toISOString().slice(0, 10));
    t += MS_PER_DAY;
  }
  return keys;
}

/** Do two half-open ms intervals [aStart,aEnd) and [bStart,bEnd) overlap? Shared
 *  by the slot engine's busy-interval subtraction (below) and any other
 *  conflict check that needs the same buffer-padded intersection test — e.g.
 *  `rescheduleBooking` in scheduling-bookings.service.ts. */
export function intervalsOverlap(
  aStart: number,
  aEnd: number,
  bStart: number,
  bEnd: number,
): boolean {
  return aStart < bEnd && bStart < aEnd;
}

export function overlappingClosures<T extends TimeWindow>(
  closures: readonly T[],
  start: number,
  end: number,
): T[] {
  return closures.filter((closure) => intervalsOverlap(start, end, +closure.start, +closure.end));
}

/** Subtract `busy` intervals from `free` intervals (both in ms). */
function subtractIntervals(free: Interval[], busy: Interval[]): Interval[] {
  let result = [...free];
  for (const b of busy) {
    const next: Interval[] = [];
    for (const f of result) {
      if (!intervalsOverlap(b.start, b.end, f.start, f.end)) {
        next.push(f); // no overlap
        continue;
      }
      if (b.start > f.start) next.push({ start: f.start, end: b.start });
      if (b.end < f.end) next.push({ start: b.end, end: f.end });
    }
    result = next;
  }
  return result;
}

/** Working UTC intervals for one resource on one local calendar date. */
function intervalsForDate(res: ResourceAvailability, dateKey: string): Interval[] {
  const overrides = res.rules.filter((r) => r.date === dateKey);
  // An override replaces that date's weekly hours entirely (cal.diy semantics).
  const applicable = overrides.length
    ? overrides
    : res.rules.filter((r) => r.date == null && r.days.includes(dateKeyDayOfWeek(dateKey)));

  const out: Interval[] = [];
  const [y, mo, d] = dateKey.split('-').map(Number);
  for (const rule of applicable) {
    const startMin = parseHmToMinutes(rule.startTime);
    const endMin = parseHmToMinutes(rule.endTime);
    if (endMin <= startMin) continue; // day off / empty range
    const start = zonedTimeToUtc(
      res.timezone,
      y,
      mo,
      d,
      Math.floor(startMin / 60),
      startMin % 60,
    ).getTime();
    const end = zonedTimeToUtc(
      res.timezone,
      y,
      mo,
      d,
      Math.floor(endMin / 60),
      endMin % 60,
    ).getTime();
    out.push({ start, end });
  }
  return mergeIntervals(out);
}

/** Intersection of two interval sets (both will be merged first). */
function intersectIntervals(a: Interval[], b: Interval[]): Interval[] {
  const A = mergeIntervals(a);
  const B = mergeIntervals(b);
  const out: Interval[] = [];
  let i = 0;
  let j = 0;
  while (i < A.length && j < B.length) {
    const start = Math.max(A[i].start, B[j].start);
    const end = Math.min(A[i].end, B[j].end);
    if (end > start) out.push({ start, end });
    if (A[i].end < B[j].end) i++;
    else j++;
  }
  return out;
}

/** Merge overlapping/adjacent intervals (sorted by start). */
function mergeIntervals(intervals: Interval[]): Interval[] {
  if (intervals.length < 2) return intervals;
  const sorted = [...intervals].sort((a, b) => a.start - b.start);
  const merged: Interval[] = [sorted[0]];
  for (let i = 1; i < sorted.length; i++) {
    const last = merged[merged.length - 1];
    if (sorted[i].start <= last.end) last.end = Math.max(last.end, sorted[i].end);
    else merged.push(sorted[i]);
  }
  return merged;
}

/** Slice a free interval into length-minute slots stepping by `step` minutes. */
function sliceSlots(
  interval: Interval,
  lengthMin: number,
  stepMin: number,
  windowStart: number,
  gridStart = interval.start,
): number[] {
  const starts: number[] = [];
  const lengthMs = lengthMin * MS_PER_MIN;
  const stepMs = stepMin * MS_PER_MIN;
  const firstFreeStart = Math.max(windowStart, interval.start);
  let s = gridStart + Math.ceil((firstFreeStart - gridStart) / stepMs) * stepMs;
  while (s + lengthMs <= interval.end) {
    starts.push(s);
    s += stepMs;
  }
  return starts;
}

/** Expand a resource's availability (weekly rules + overrides) into merged UTC
 *  working intervals spanning [windowStart, windowEnd] (ms). Padded ±1 day so a
 *  slot near a timezone boundary isn't missed. */
function expandFreeIntervals(
  res: ResourceAvailability,
  windowStart: number,
  windowEnd: number,
): Interval[] {
  const startKey = zonedDateKey(new Date(windowStart - MS_PER_DAY), res.timezone);
  const endKey = zonedDateKey(new Date(windowEnd + MS_PER_DAY), res.timezone);
  const free: Interval[] = [];
  for (const dateKey of dateKeysBetween(startKey, endKey))
    free.push(...intervalsForDate(res, dateKey));
  return mergeIntervals(free);
}

/** Total working minutes for a resource within [from, to] — drives utilization. */
export function availableMinutes(res: ResourceAvailability, from: Date, to: Date): number {
  const intervals = expandFreeIntervals(res, from.getTime(), to.getTime());
  let total = 0;
  for (const iv of intervals) {
    const s = Math.max(iv.start, from.getTime());
    const e = Math.min(iv.end, to.getTime());
    if (e > s) total += (e - s) / MS_PER_MIN;
  }
  return total;
}

export function computeSlots(input: ComputeSlotsInput): Slot[] {
  const { eventType, resources, bookings, rangeStart, rangeEnd, now } = input;
  const length = eventType.length;
  const step =
    eventType.slotInterval && eventType.slotInterval > 0 ? eventType.slotInterval : length;
  const beforeBuffer = eventType.beforeBuffer ?? 0;
  const afterBuffer = eventType.afterBuffer ?? 0;
  const notice = eventType.minimumBookingNotice ?? 0;

  // 1. Effective window.
  const windowStart = Math.max(rangeStart.getTime(), now.getTime() + notice * MS_PER_MIN);
  let windowEnd = rangeEnd.getTime();
  if (eventType.periodType !== 'unlimited' && eventType.periodDays && eventType.periodDays > 0) {
    windowEnd = Math.min(windowEnd, now.getTime() + eventType.periodDays * MS_PER_DAY);
  }
  if (windowStart >= windowEnd) return [];

  // 2-4. Per-resource slot starts.
  const serviceRules = input.serviceRules?.length ? input.serviceRules : null;
  const perResource = new Map<string, Set<number>>();
  for (const res of resources) {
    let free = expandFreeIntervals(res, windowStart, windowEnd);

    // Intersect with the service's own weekly windows (in this resource's tz):
    // a slot needs both the service to be offered AND the resource to be free.
    if (serviceRules) {
      const serviceFree = expandFreeIntervals(
        { resourceId: res.resourceId, timezone: res.timezone, rules: serviceRules },
        windowStart,
        windowEnd,
      );
      free = intersectIntervals(free, serviceFree);
    }

    // Subtract this resource's bookings, padded by buffers.
    const busy: Interval[] = bookings
      .filter((b) => b.resourceId === res.resourceId)
      .map((b) => ({
        start: b.start.getTime() - beforeBuffer * MS_PER_MIN,
        end: b.end.getTime() + afterBuffer * MS_PER_MIN,
      }));
    const starts = new Set<number>();
    for (const interval of subtractIntervals(free, busy)) {
      // Clamp interval to the window before slicing.
      const clamped: Interval = {
        start: Math.max(interval.start, windowStart),
        end: Math.min(interval.end, windowEnd),
      };
      if (clamped.end - clamped.start < length * MS_PER_MIN) continue;
      const gridStart = input.alignSlotStarts
        ? free.find((window) => window.start <= interval.start && interval.end <= window.end)?.start
        : undefined;
      for (const s of sliceSlots(interval, length, step, windowStart, gridStart)) {
        if (s >= windowStart && s + length * MS_PER_MIN <= windowEnd) starts.add(s);
      }
    }
    perResource.set(res.resourceId, starts);
  }

  // 5. Combine across resources.
  const lengthMs = length * MS_PER_MIN;
  const collective = eventType.schedulingType === 'collective' && resources.length > 1;
  const byStart = new Map<number, string[]>();
  for (const [resourceId, starts] of perResource) {
    for (const s of starts) {
      const list = byStart.get(s) ?? [];
      list.push(resourceId);
      byStart.set(s, list);
    }
  }

  const slots: Slot[] = [];
  for (const [start, resourceIds] of byStart) {
    if (collective && resourceIds.length !== resources.length) continue;
    // Check the actual visit window without shifting the existing slot grid.
    if (
      input.closures?.length &&
      overlappingClosures(input.closures, start, start + lengthMs).length
    )
      continue;
    slots.push({ start: new Date(start), end: new Date(start + lengthMs), resourceIds });
  }
  slots.sort((a, b) => a.start.getTime() - b.start.getTime());
  return slots;
}
