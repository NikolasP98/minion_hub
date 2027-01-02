/** Pure rules of the appointment journey's client list: grouping, order, day filter. */
import { instantDateKey } from '$lib/time/zoned';
import { isLiveBookingStatus } from '../booking-lifecycle';
import type { CalendarBooking } from '../calendar-window';

export interface JourneyVisit {
  /** The visit's lead booking: what a selection opens. */
  id: string;
  start: string;
  service: string;
}
export interface JourneyClient {
  /** Party, else contact, else the booking itself for a client nobody linked. */
  key: string;
  name: string | null;
  partyId: string | null;
  contactId: string | null;
  /** Upcoming visits, soonest first. Empty = nothing booked. */
  visits: JourneyVisit[];
}
export interface JourneyBookingRow {
  id: string;
  start: string;
  service: string;
  name: string | null;
  partyId: string | null;
  contactId: string | null;
  groupId: string | null;
  groupSeq: number | null;
}

/** One entry per client, soonest visit first; the services of one visit read as one line. */
export function groupJourneyClients(rows: readonly JourneyBookingRow[]): JourneyClient[] {
  const sorted = [...rows].sort(
    (a, b) => Date.parse(a.start) - Date.parse(b.start) || (a.groupSeq ?? 0) - (b.groupSeq ?? 0),
  );
  const clients = new Map<string, JourneyClient>();
  const visits = new Map<string, JourneyVisit>();
  for (const r of sorted) {
    const visit = r.groupId ? visits.get(r.groupId) : undefined;
    if (visit) {
      visit.service += ` · ${r.service}`;
      continue;
    }
    const key = r.partyId ?? r.contactId ?? r.groupId ?? r.id;
    let client = clients.get(key);
    if (!client) {
      client = { key, name: r.name, partyId: r.partyId, contactId: r.contactId, visits: [] };
      clients.set(key, client);
    }
    const next = { id: r.id, start: r.start, service: r.service };
    client.visits.push(next);
    if (r.groupId) visits.set(r.groupId, next);
  }
  return [...clients.values()];
}

/** One row per person: the first stays, so booked rows go in before the ones without a visit. */
export function oneRowEach(clients: readonly JourneyClient[]): JourneyClient[] {
  const seen = new Set<string>();
  return clients.filter((c) => !seen.has(c.key) && seen.add(c.key));
}

/** The clients booked on one day, by time. Cancelled, rejected and missed visits do not count. */
export function clientsOnDay(
  bookings: readonly CalendarBooking[],
  day: string,
  timeZone: string,
  serviceOf: (eventTypeId: string) => string,
): JourneyClient[] {
  return groupJourneyClients(
    bookings
      .filter(
        (b) =>
          (isLiveBookingStatus(b.status) || b.status === 'completed') &&
          instantDateKey(new Date(b.start), timeZone) === day,
      )
      .map((b) => ({
        id: b.id,
        start: b.start,
        service: serviceOf(b.eventTypeId),
        name: b.attendeeName,
        partyId: b.partyId ?? null,
        contactId: null,
        groupId: b.groupId ?? null,
        groupSeq: b.groupSeq ?? null,
      })),
  );
}

export interface OpenVisit {
  client: Omit<JourneyClient, 'visits'>;
  visit: JourneyVisit;
}
/**
 * The list with the visit being worked on kept in its place: completing it ends "upcoming", but
 * its client must not jump away while the charge and the receipt are still to do.
 */
export function withOpenVisit(
  clients: readonly JourneyClient[],
  open: OpenVisit | null,
): JourneyClient[] {
  if (!open || clients.some((c) => c.visits.some((v) => v.id === open.visit.id)))
    return [...clients];
  const { client, visit } = open;
  const rest = clients.find((c) => c.key === client.key);
  const kept: JourneyClient = {
    ...client,
    visits: [...(rest?.visits ?? []), visit].sort(
      (a, b) => Date.parse(a.start) - Date.parse(b.start),
    ),
  };
  const others = clients.filter((c) => c.key !== client.key);
  const at = others.findIndex(
    (c) => !c.visits[0] || Date.parse(c.visits[0].start) > Date.parse(kept.visits[0].start),
  );
  return others.toSpliced(at < 0 ? others.length : at, 0, kept);
}

/** The row a selected appointment belongs to. */
export function clientOfBooking(
  clients: readonly JourneyClient[],
  booking: { id: string; partyId?: string | null } | null,
): JourneyClient | null {
  if (!booking) return null;
  return (
    clients.find((c) => c.visits.some((v) => v.id === booking.id)) ??
    clients.find((c) => !!booking.partyId && c.partyId === booking.partyId) ??
    null
  );
}
