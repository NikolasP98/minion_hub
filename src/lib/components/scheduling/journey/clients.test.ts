import { describe, expect, it } from 'vitest';
import type { CalendarBooking } from '../calendar-window';
import {
  clientOfBooking,
  clientsOnDay,
  groupJourneyClients,
  oneRowEach,
  withOpenVisit,
  type JourneyBookingRow,
  type JourneyClient,
} from './clients';

const row = (id: string, start: string, over: Partial<JourneyBookingRow> = {}) => ({
  id,
  start,
  service: `S-${id}`,
  name: `N-${id}`,
  partyId: `p-${id}`,
  contactId: null,
  groupId: null,
  groupSeq: null,
  ...over,
});
const idle = (key: string): JourneyClient => ({
  key,
  name: key,
  partyId: key,
  contactId: null,
  visits: [],
});

describe('client list order', () => {
  it('puts the soonest visit first and lists one client once, with every visit', () => {
    const list = groupJourneyClients([
      row('late', '2027-01-08T15:00:00Z', { partyId: 'v' }),
      row('b', '2027-01-07T16:00:00Z'),
      row('soon', '2027-01-07T15:00:00Z', { partyId: 'v' }),
    ]);
    expect(list.map((c) => [c.key, c.visits.map((v) => v.id)])).toEqual([
      ['v', ['soon', 'late']],
      ['p-b', ['b']],
    ]);
  });

  it('one person is one row, and the row with the visit wins', () => {
    const booked = {
      ...idle('v'),
      visits: [{ id: 'b', start: '2027-01-08T15:00:00Z', service: 'S' }],
    };
    expect(oneRowEach([booked, idle('a'), idle('v'), idle('a')])).toEqual([booked, idle('a')]);
  });

  it('reads the services of one visit as one line, in their order', () => {
    const at = '2027-01-07T15:00:00Z';
    const [client] = groupJourneyClients([
      row('2', at, { partyId: 'v', groupId: 'g', groupSeq: 1, service: 'Second' }),
      row('1', at, { partyId: 'v', groupId: 'g', groupSeq: 0, service: 'First' }),
    ]);
    expect(client.visits).toEqual([{ id: '1', start: at, service: 'First · Second' }]);
  });

  it('keeps two clients nobody linked apart', () => {
    const none = { partyId: null, name: null };
    expect(
      groupJourneyClients([
        row('a', '2027-01-07T15:00:00Z', none),
        row('b', '2027-01-07T16:00:00Z', none),
      ]),
    ).toHaveLength(2);
  });
});

describe('day filter', () => {
  const booking = (id: string, start: string, status = 'accepted') =>
    ({ id, start, status, eventTypeId: 'e', attendeeName: id, partyId: id }) as CalendarBooking;

  it('uses the calendar day of the clinic, by time, without cancelled or missed visits', () => {
    const list = clientsOnDay(
      [
        booking('evening', '2027-01-08T01:00:00Z'), // 20:00 in Lima, still the 7th
        booking('morning', '2027-01-07T14:00:00Z', 'completed'),
        booking('next-day', '2027-01-08T14:00:00Z'),
        booking('cancelled', '2027-01-07T15:00:00Z', 'cancelled'),
        booking('missed', '2027-01-07T15:00:00Z', 'no_show'),
      ],
      '2027-01-07',
      'America/Lima',
      () => 'Service',
    );
    expect(list.map((c) => c.key)).toEqual(['morning', 'evening']);
  });
});

describe('the visit being worked on', () => {
  const [mateo, valeria, bruno] = groupJourneyClients([
    row('m', '2027-01-07T15:00:00Z', { partyId: 'mateo' }),
    row('v', '2027-01-07T20:00:00Z', { partyId: 'valeria' }),
    row('b', '2027-01-08T16:00:00Z', { partyId: 'bruno' }),
  ]);
  const open = { client: valeria, visit: valeria.visits[0] };

  it('stays in its place once it is completed and no longer upcoming', () => {
    const list = withOpenVisit([mateo, bruno, idle('ana'), idle('valeria')], open);
    expect(list.map((c) => c.key)).toEqual(['mateo', 'valeria', 'bruno', 'ana']);
  });

  it('keeps the client’s next visit beside it', () => {
    const later = { id: 'v2', start: '2027-02-01T15:00:00Z', service: 'Again' };
    const list = withOpenVisit([mateo, bruno, { ...valeria, visits: [later] }], open);
    expect(list[1].visits.map((v) => v.id)).toEqual(['v', 'v2']);
  });

  it('changes nothing while the list still has the visit, or nothing is open', () => {
    const all = [mateo, valeria, bruno];
    expect(withOpenVisit(all, open)).toEqual(all);
    expect(withOpenVisit(all, null)).toEqual(all);
  });

  it('is found by its booking first, then by its client', () => {
    const all = [mateo, valeria, idle('ana')];
    expect(clientOfBooking(all, { id: 'v' })?.key).toBe('valeria');
    expect(clientOfBooking(all, { id: 'old', partyId: 'ana' })?.key).toBe('ana');
    expect(clientOfBooking(all, { id: 'old', partyId: null })).toBeNull();
    expect(clientOfBooking(all, null)).toBeNull();
  });
});
