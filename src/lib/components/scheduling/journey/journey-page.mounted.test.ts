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
// The service picker draws its rows only in a browser.
vi.mock('$app/environment', async (original) => ({
  ...(await original<typeof import('$app/environment')>()),
  browser: true,
}));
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
/** Closed on the fixture day from 16:00 to 20:00; the server refuses it until staff confirm. */
const CLOSURE = {
  id: 'closure-1',
  groupId: 'g1',
  groupSize: 1,
  start: at(DAY, '16:00'),
  end: at(DAY, '20:00'),
  reason: 'Staff training',
};
type Placement = { start: string; confirmedClosureIds?: string[] };
const placements: Placement[] = [];
/** What the stubbed server really wrote. */
const accepted: Placement[] = [];
const place = (init: RequestInit) => {
  const body = JSON.parse(String(init.body)) as Placement;
  placements.push(body);
  if (!body.confirmedClosureIds?.includes(CLOSURE.id))
    return Response.json({ code: 'agenda_closed', closures: [CLOSURE] }, { status: 409 });
  accepted.push(body);
  return Response.json({ booking: { id: 'valeria', startTime: body.start } });
};

beforeEach(() => {
  writes.length = placements.length = accepted.length = 0;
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
      if (init?.method === 'PATCH' || (init?.method === 'POST' && url === '/api/pos/appointments'))
        return place(init);
      if (url.includes('/slots?')) return Response.json({ slots: [] });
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
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  page.data = {};
});

const mount = (more = {}) =>
  render(JourneyPage, { data: { ...data(), ...more }, posSettings } as never);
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

  it('two contact records of one person are one row, and the row with the appointment stays', async () => {
    const again = { ...ROSA, name: 'Rosa again', contactId: 'c-rosa-2' };
    const other = { ...ROSA, key: 'p-valeria', partyId: 'p-valeria', name: 'Valeria again' };
    mount({ clients: [...data().clients, again, other] });
    expect(names()).toEqual(['Mateo Q.', 'Valeria R.', 'Bruno A.', 'Rosa M.']);
    await fireEvent.click(client('Valeria'));
    await waitFor(() => expect(steps()).not.toBeNull());
  });

  it('"Show more clients" adds only people who are not listed yet', async () => {
    const original = globalThis.fetch;
    const sara = { ...ROSA, key: 'c-sara', partyId: null, contactId: 'c-sara', name: 'Sara' };
    const clients = [ROSA, sara, { ...sara, name: 'Sara again' }];
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).startsWith('/api/pos/journey/clients?')
        ? Promise.resolve(Response.json({ clients, nextOffset: null }))
        : original(input, init),
    );
    mount({ nextOffset: 40 });
    await fireEvent.click(screen.getByRole('button', { name: /more/i }));
    await waitFor(() => expect(names()).toContain('Sara'));
    expect(names()).toEqual(['Mateo Q.', 'Valeria R.', 'Bruno A.', 'Rosa M.', 'Sara']);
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
    expect(summary.textContent).not.toContain('Unpaid');
  });

  it('"More details" repeats nothing of the summary and loses nothing', async () => {
    const detail = detailOf('valeria');
    Object.assign(detail.booking, {
      crmContactId: 'c1',
      attendeePhone: '+51900000101',
      attendeeEmail: 'valeria@example.test',
    });
    const member = (id: string, seq: number, title: string, status = 'accepted') => ({
      id,
      seq,
      eventTypeId: 'et0',
      eventTypeTitle: title,
      productId: null,
      status,
      minutes: 30,
      paid: false,
      price: 100,
      paidAmount: 0,
      currency: 'PEN',
      funding: 'cash',
      referenced: [],
    });
    Object.assign(detail, {
      contact: { id: 'c1', displayName: 'Valeria Ramos', partyId: null },
      visit: {
        groupId: 'g1',
        members: [
          member('valeria', 0, 'Lip filler'),
          member('second', 1, 'Skin booster', 'completed'),
        ],
      },
      products: [{ productId: 'cream', name: 'Cream', qty: 2, unitPrice: 30, paid: false }],
    });
    const original = globalThis.fetch;
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
      !init?.method && String(input).endsWith('/valeria')
        ? Promise.resolve(Response.json(detail))
        : original(input, init),
    );
    const { container } = mount();
    await fireEvent.click(client('Valeria'));
    const more = (await screen.findByText('More details')).closest('details')!;
    more.open = true;
    await fireEvent(more, new Event('toggle'));
    const column = container.querySelector<HTMLElement>('.detail')!;
    await waitFor(() => expect(column.textContent).toContain('Unpaid'));
    const count = (text: string) => column.textContent!.split(text).length - 1;
    for (const once of [
      '15:00',
      'Valeria R.',
      'Valeria Ramos',
      '+51900000101',
      'valeria@example.test',
      'Leiva',
      'Cream × 2',
      'Confirmed',
      'Completed',
      'Change date, time or team member',
      'Add service',
      'Add product',
    ])
      expect([once, count(once)]).toEqual([once, 1]);
    for (const name of ['Lip filler', 'Skin booster']) {
      expect(more.textContent).not.toContain(name);
      // Once as the line, once as the hidden name of its menu.
      expect(count(name)).toBe(2);
      expect(column.textContent).toContain(`Actions for ${name}`);
    }
    expect(count('30 min')).toBe(2);
    expect(within(column).getByRole('button', { name: 'Increase quantity' })).toBeTruthy();

    // The page's copy of a row still finds its place in the visit.
    await fireEvent.click(within(column).getByRole('button', { name: 'Actions for Skin booster' }));
    const up = await screen.findByRole('menuitem', { name: 'Move up' });
    await fireEvent.pointerMove(up, { pointerType: 'mouse' });
    await fireEvent.click(up);
    await waitFor(() => expect(writes).toEqual(['POST /api/pos/appointments/valeria/group']));
  });

  it('missing stock after completing is said once, outside "More details", and can be closed', async () => {
    page.data = {
      ...page.data,
      permissions: { permissions: ['pos:view', 'pos:edit', 'stock:view', 'stock:edit'] },
    };
    const items = [
      { itemName: 'Syringe', unit: 'unit', needed: 3, left: 2, deducted: 2, missing: 1 },
    ];
    const detail = detailOf('valeria');
    const original = globalThis.fetch;
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'POST' && url.endsWith('/complete')) {
        detail.booking.status = 'completed';
        Object.assign(detail, { stockShortages: [{ bookingId: 'valeria', items }] });
        const warning = { bookingId: 'valeria', message: 'short', items };
        return Promise.resolve(
          Response.json({ ok: true, stockWarning: warning, stockWarnings: [warning] }),
        );
      }
      if (init?.method === 'POST' && url === '/api/stock/shortages/valeria') {
        Object.assign(detail, { stockShortages: [] });
        writes.push(`POST ${url}`);
        return Promise.resolve(Response.json({ ok: true }));
      }
      return !init?.method && url.endsWith('/valeria')
        ? Promise.resolve(Response.json(detail))
        : original(input, init);
    });
    mount();
    await fireEvent.click(client('Valeria'));
    await waitFor(() => expect(steps()?.textContent).toContain('12 → 11 unit'));
    await fireEvent.click(within(steps()!).getByRole('button', { name: /Complete|Confirm/ }));
    const alert = await screen.findByRole('alert', { name: 'Missing stock' });
    expect(alert.closest('details')).toBeNull();
    expect(alert.textContent).toContain('2 deducted, 1 missing');
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    await fireEvent.click(within(alert).getByRole('button', { name: 'Mark as resolved' }));
    const dialog = await screen.findByRole('alertdialog');
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Mark as resolved' }));
    await waitFor(() => expect(screen.queryByRole('alert', { name: 'Missing stock' })).toBeNull());
    expect(writes).toEqual(['POST /api/stock/shortages/valeria']);
  });

  it('offers the appointment picker only when the client has more than one', async () => {
    const second = { id: 'later', start: at(NEXT, '09:00'), service: 'Consulta inicial' };
    const clients = data().clients.map((c) =>
      c.name === 'Valeria R.' ? { ...c, visits: [...c.visits, second] } : c,
    );
    const { container } = mount({ clients });
    const picker = () => within(container.querySelector('.detail')!).queryByText('Appointment');
    await fireEvent.click(client('Mateo'));
    await screen.findByText('More details');
    expect(picker()).toBeNull();
    await fireEvent.click(client('Valeria'));
    await waitFor(() => expect(picker()).not.toBeNull());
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

describe('placing a visit in closed agenda hours', () => {
  const typeTime = (input: HTMLElement, value: string) =>
    fireEvent.input(input, { target: { value } });
  const warning = async () => {
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog.textContent).toContain('Staff training');
    expect(accepted).toEqual([]);
    return within(dialog);
  };

  /** Rosa, first service, Leiva, 16:00: a time typed by staff over the closed hours. */
  async function bookClosed() {
    // happy-dom has no layout: the service picker's virtual rows need a height.
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.tagName === 'TR' ? 44 : 480;
    });
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(800);
    const { container } = mount({ closures: [CLOSURE] });
    await fireEvent.click(client('Rosa'));
    await fireEvent.click(await screen.findByRole('button', { name: 'Book an appointment' }));
    await fireEvent.click(screen.getByRole('button', { name: /Add service/ }));
    const row = await waitFor(() => {
      const found = [...document.querySelectorAll('tbody tr[data-row-index]')].find((tr) =>
        tr.textContent?.includes('Consulta inicial'),
      );
      expect(found).toBeTruthy();
      return found!;
    });
    await fireEvent.dblClick(row);
    await fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    await fireEvent.click(screen.getByRole('combobox', { name: 'Team' }));
    const leiva = await waitFor(() => {
      const found = [...document.querySelectorAll('[data-part="item"]')].find((el) =>
        el.textContent?.includes('Leiva'),
      );
      expect(found).toBeTruthy();
      return found!;
    });
    await fireEvent.click(leiva);
    // The agenda gives the day, the form the time.
    const column = container.querySelector<HTMLElement>(`[data-col-key*="${DAY}"]`)!;
    await fireEvent.click(column, { detail: 1 });
    await fireEvent.click(container.querySelector('.override-box input[type="checkbox"]')!);
    await typeTime(container.querySelector('.override-box input[type="time"]')!, '16:00');
    await waitFor(() => expect(container.textContent).toContain('The agenda is closed'));
    await fireEvent.click(screen.getByRole('button', { name: 'Confirm booking' }));
    return warning();
  }

  /** Valeria from 15:00 to 16:30 through "More details"; the visit is an hour long. */
  async function moveClosed() {
    mount({ closures: [CLOSURE] });
    await fireEvent.click(client('Valeria'));
    await fireEvent.click(await screen.findByRole('button', { name: /Change date, time/ }));
    await typeTime(document.querySelector('.edit-box input[type="time"]')!, '16:30');
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    return warning();
  }

  for (const [what, attempt, start] of [
    ['a new appointment', bookClosed, '16:00'],
    ['a moved appointment', moveClosed, '16:30'],
  ] as const) {
    it(`${what}: staff confirm and the same write goes through`, async () => {
      const dialog = await attempt();
      await fireEvent.click(dialog.getByRole('button', { name: 'Continue anyway' }));
      await waitFor(() => expect(accepted).toHaveLength(1));
      expect(placements[0].start).toBe(at(DAY, start));
      expect(accepted[0]).toEqual({ ...placements[0], confirmedClosureIds: [CLOSURE.id] });
    });

    it(`${what}: cancelling the warning writes nothing`, async () => {
      const dialog = await attempt();
      await fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
      expect(placements).toHaveLength(1);
      expect(accepted).toEqual([]);
    });
  }
});
