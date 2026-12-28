// @vitest-environment happy-dom
/** The page itself: order, day filter, select and back, the steps beside a selection, permissions. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { page } from '$app/state';
import {
  EVENT_TYPES,
  FIXTURE_DAY,
  FIXTURE_TIME_ZONE,
  RESOURCES,
} from '../../../../../tests/fixtures/mobile-composition/seed';
import { calendarWindowScope } from '../calendar-window';
import { groupJourneyClients, type JourneyClient } from './clients';

vi.mock('$app/state', async (original) => {
  const actual = await original<typeof import('$app/state')>();
  const { reactivePage } = await import('../__fixtures__/reactive-page.svelte');
  return { ...actual, page: reactivePage({ ...actual.page }) };
});
const { default: JourneyPage } =
  await import('../../../../routes/(app)/pos/journey/PageBody.svelte');

const DAY = FIXTURE_DAY; // a Tuesday
const NEXT = '2026-09-09';
const at = (day: string, time: string) => new Date(`${day}T${time}:00-05:00`).toISOString();
const booking = (id: string, name: string, day: string, time: string, status = 'accepted') => ({
  id,
  attendeeName: name,
  partyId: `p-${id}`,
  resourceId: 'r1',
  eventTypeId: 'et0',
  start: at(day, time),
  end: at(day, `${String(Number(time.slice(0, 2)) + 1).padStart(2, '0')}:00`),
  status,
});
const BOOKINGS = [
  booking('valeria', 'Valeria R.', DAY, '15:00'),
  booking('mateo', 'Mateo Q.', DAY, '10:00'),
  booking('bruno', 'Bruno A.', NEXT, '11:00'),
];
const ROSA: JourneyClient = {
  key: 'p-rosa',
  name: 'Rosa M.',
  partyId: 'p-rosa',
  contactId: 'c-rosa',
  visits: [],
};
const scope = calendarWindowScope('org-a', FIXTURE_TIME_ZONE);
const data = () => ({
  day: DAY,
  orgTz: FIXTURE_TIME_ZONE,
  calendarScope: scope,
  bookings: BOOKINGS,
  closures: [],
  clients: [
    ...groupJourneyClients(
      BOOKINGS.map((b) => ({
        id: b.id,
        start: b.start,
        service: 'Consulta inicial',
        name: b.attendeeName,
        partyId: b.partyId,
        contactId: null,
        groupId: null,
        groupSeq: null,
      })),
    ),
    ROSA,
  ],
  nextOffset: null,
  resources: RESOURCES,
  eventTypes: EVENT_TYPES.map((e) => ({ ...e, price: 850, currency: 'PEN' })),
});
const detailOf = (id: string) => {
  const b = BOOKINGS.find((x) => x.id === id)!;
  return {
    booking: {
      id,
      status: b.status,
      title: null,
      eventTypeId: b.eventTypeId,
      resourceId: b.resourceId,
      productId: 'prod',
      partyId: b.partyId,
      startTime: b.start,
      endTime: b.end,
      attendeeName: b.attendeeName,
      attendeeEmail: null,
      attendeePhone: null,
      crmContactId: null,
      notes: null,
      clientNote: null,
      updatedAt: b.start,
    },
    eventType: { id: b.eventTypeId, title: 'Consulta inicial' },
    resource: { id: 'r1', name: 'Leiva', profileId: null },
    contact: null,
    statusHistory: [],
    grant: null,
    plan: null,
    series: null,
    accrual: null,
    tickets: [],
    tags: { own: [], contact: [], service: [] },
    visit: null,
    products: [],
    unitPrice: 850,
    currency: 'PEN',
  };
};
const posSettings = { methods: [], paymentPolicyRevision: 'a'.repeat(64), shiftMode: 'manual' };
const writes: string[] = [];

beforeEach(() => {
  writes.length = 0;
  page.data = {
    activeOrgId: 'org-a',
    user: { id: 'user-a' },
    openShift: null,
    permissions: { permissions: ['pos:view', 'pos:create', 'pos:edit', 'stock:view'] },
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method && init.method !== 'GET') writes.push(`${init.method} ${url}`);
      if (url === '/api/stock/bins')
        return Response.json([{ itemId: 'i1', warehouseId: 'w1', qty: '12' }]);
      if (url.endsWith('/complete'))
        return Response.json({
          completionRevision: 'c1',
          warehouseId: 'w1',
          issuedAtSale: null,
          accruals: [],
          defaults: [
            {
              itemId: 'i1',
              itemName: 'Syringe',
              uom: 'unit',
              consumptionUom: null,
              unitsPerStockUom: null,
              subunitsPerStockUom: null,
              diagramEnabled: false,
              qtyPerUnit: 1,
            },
          ],
        });
      const id = url.split('/').pop()!;
      if (BOOKINGS.some((b) => b.id === id)) return Response.json(detailOf(id));
      if (url.startsWith('/api/pos/appointments?'))
        return Response.json({ calendarScope: scope, bookings: [], closures: [] });
      if (url.startsWith('/api/tags')) return Response.json({ tags: [] });
      return new Response(null, { status: 404 });
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  page.data = {};
});

const mount = () => render(JourneyPage, { data: data(), posSettings } as never);
const list = () => screen.getByRole('listbox', { name: 'Clients' });
const names = () =>
  within(list())
    .getAllByRole('option')
    .map((o) => o.querySelector('.name')?.textContent);
const client = (name: string) => within(list()).getByRole('option', { name: new RegExp(name) });
const steps = () => screen.queryByRole('list', { name: /steps/i });

describe('appointment journey page', () => {
  it('lists clients by their next appointment, then those with nothing booked; no steps yet', () => {
    mount();
    expect(names()).toEqual(['Mateo Q.', 'Valeria R.', 'Bruno A.', 'Rosa M.']);
    expect(client('Rosa').textContent).toContain('Nothing booked');
    expect(steps()).toBeNull();
  });

  it('a day filters the list; the same day or the chip clears it', async () => {
    const { container } = mount();
    const head = () =>
      [...container.querySelectorAll<HTMLElement>('.head-day')].find((b) =>
        b.textContent?.includes('Sep 9'),
      )!;
    await fireEvent.click(head());
    expect(names()).toEqual(['Bruno A.']);
    expect(head().getAttribute('aria-pressed')).toBe('true');
    await fireEvent.click(head());
    expect(names()).toHaveLength(4);
    await fireEvent.click(head());
    await fireEvent.click(screen.getByRole('button', { name: /Show all|clear/i }));
    expect(names()).toHaveLength(4);
  });

  it('a client opens the appointment and its steps; back returns to the agenda and the row', async () => {
    mount();
    await fireEvent.click(client('Valeria'));
    const trail = await waitFor(() => {
      const found = steps();
      expect(found).not.toBeNull();
      return found!;
    });
    expect(client('Valeria').getAttribute('aria-selected')).toBe('true');
    const now = trail.querySelector('[aria-current="step"]') as HTMLElement;
    expect(now.dataset.step).toBe('complete');
    await waitFor(() => expect(now.textContent).toContain('12 → 11 unit'));
    expect(trail.textContent).toContain('850.00');
    await fireEvent.click(screen.getByRole('button', { name: 'Back to the agenda' }));
    await waitFor(() => expect(steps()).toBeNull());
    expect(client('Valeria').getAttribute('aria-selected')).toBe('false');
    expect(document.activeElement).toBe(client('Valeria'));
    expect(writes).toEqual([]);
  });

  it('shows time, client, service and price; the rest waits behind "More details"', async () => {
    const { container } = mount();
    await fireEvent.click(client('Valeria'));
    const summary = await waitFor(() => {
      const found = container.querySelector<HTMLElement>('[data-part="summary"]');
      expect(found).not.toBeNull();
      return found!;
    });
    const text = summary.textContent!.replace(/\s+/g, ' ');
    const places = ['15:00', 'Valeria R.', 'Consulta inicial', '850.00'].map((t) =>
      text.indexOf(t),
    );
    expect(places).not.toContain(-1);
    expect(places).toEqual([...places].sort((a, b) => a - b));
    const more = screen.getByText('More details').closest('details')!;
    expect(more.open).toBe(false);
    expect(more.textContent).toContain('Status history');
  });

  it('an event on the calendar selects its client', async () => {
    const { container } = mount();
    const block = container.querySelector<HTMLElement>('[data-booking-id="mateo"]')!;
    await fireEvent.click(block.querySelector('button') ?? block);
    await waitFor(() => expect(client('Mateo').getAttribute('aria-selected')).toBe('true'));
  });

  it('a client with nothing booked gets a way to book, with the client already chosen', async () => {
    mount();
    await fireEvent.click(client('Rosa'));
    expect(steps()).toBeNull();
    await fireEvent.click(await screen.findByRole('button', { name: 'Book an appointment' }));
    expect(screen.queryByRole('listbox', { name: 'Clients' })).toBeNull();
    expect(screen.getByText('Rosa M.')).toBeTruthy();
  });

  it('a role that may only look gets no action', async () => {
    page.data = { ...page.data, permissions: { permissions: ['pos:view'] } };
    mount();
    expect(screen.queryByRole('button', { name: 'Add' })).toBeNull();
    await fireEvent.click(client('Valeria'));
    const trail = await waitFor(() => {
      expect(steps()).not.toBeNull();
      return steps()!;
    });
    expect(within(trail).queryAllByRole('button')).toHaveLength(0);
    expect(trail.textContent).toContain('Your role cannot do this step');
  });
});
