// @vitest-environment happy-dom
/**
 * Spec 116 slice 1 (FR-008, FR-012b) — the drawer acts only on the booking it
 * shows. Mounts the real `BookingDetailDrawer` over a stubbed `fetch` whose
 * detail reads can be HELD, then proves:
 *   1. switching A → B while B's read is held renders the loading state and
 *      leaves nothing that writes (no footer verb, no notes field, no A data);
 *   2. a mutation on A whose reload resolves after the switch never replaces
 *      B's detail;
 *   3. completing a visit hands the dialog only its live members.
 */
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { tick } from 'svelte';
import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/svelte';

vi.mock('$app/state', async (original) => {
  const actual = await original<typeof import('$app/state')>();
  const { reactivePage } = await import('./__fixtures__/reactive-page.svelte');
  return { ...actual, page: reactivePage({ ...actual.page }) };
});
const { page } = await import('$app/state');
const { default: BookingDetailDrawer } = await import('./BookingDetailDrawer.svelte');

const TZ = 'America/Lima';
const detailOf = (id: string, attendeeName: string, extra: Record<string, unknown> = {}) => ({
  booking: {
    id,
    status: 'accepted',
    title: null,
    eventTypeId: 'et1',
    resourceId: 'r1',
    productId: null,
    partyId: null,
    startTime: '2026-10-07T14:00:00.000Z',
    endTime: '2026-10-07T15:00:00.000Z',
    attendeeName,
    attendeeEmail: null,
    attendeePhone: null,
    crmContactId: null,
    notes: `${attendeeName} note`,
    clientNote: null,
    updatedAt: '2026-10-07T00:00:00.000Z',
  },
  eventType: { id: 'et1', title: 'Consulta' },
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
  ...extra,
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

interface Net {
  details: Record<string, unknown>;
  /** A held detail read: the next GET of that id waits for `release`. */
  hold: Record<string, ReturnType<typeof deferred<void>>>;
  writes: string[];
  gets: string[];
  /** Spec 158: answer a write with this reply instead of `{ ok: true }`. */
  writeReply?: (method: string, url: string, body: unknown) => Response | undefined;
  /** Spec 158: writes reject like a network failure; reads keep working. */
  throws?: boolean;
}
let net: Net;

beforeEach(() => {
  net = { details: {}, hold: {}, writes: [], gets: [] };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (method !== 'GET') {
        net.writes.push(`${method} ${url}`);
        if (net.throws) throw new TypeError('Failed to fetch');
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
        return net.writeReply?.(method, url, body) ?? Response.json({ ok: true });
      }
      net.gets.push(url);
      if (url.startsWith('/api/tags')) return Response.json({ tags: [] });
      // The consumption dialog's completion preview (one GET per member).
      if (url.endsWith('/complete'))
        return Response.json({
          completionRevision: 'c1.rev',
          issuedAtSale: null,
          accruals: [],
          defaults: [],
        });
      const id = url.split('/').pop()!;
      const held = net.hold[id];
      if (held) {
        delete net.hold[id];
        await held.promise;
      }
      const d = net.details[id];
      return d ? Response.json(d) : new Response(null, { status: 404 });
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const props = (bookingId: string) => ({
  bookingId,
  canEdit: true,
  timeZone: TZ,
  mutationScope: 'scheduling:org-a',
  onclose: () => {},
});

describe('BookingDetailDrawer acts on the booking it shows (spec 116 FR-008)', () => {
  it('while B loads: loading state, no writer reachable, no write sent', async () => {
    net.details.A = detailOf('A', 'Ana');
    net.details.B = detailOf('B', 'Beto');
    const view = render(BookingDetailDrawer, props('A'));
    await view.findByRole('button', { name: 'Mark no-show' });

    const holdB = deferred<void>();
    net.hold.B = holdB;
    await view.rerender(props('B'));

    // Whatever is still on screen, nothing may write A while B is selected.
    const noShow = view.queryByRole('button', { name: 'Mark no-show' });
    if (noShow) await fireEvent.click(noShow);
    expect(net.writes).toEqual([]);
    expect(noShow).toBeNull();
    expect(view.container.querySelector('textarea')).toBeNull();
    expect(view.container.textContent).not.toContain('Ana');

    holdB.resolve();
    await waitFor(() => expect(view.container.textContent).toContain('Beto'));
    expect(view.getByRole('button', { name: 'Mark no-show' })).toBeTruthy();
    expect(net.writes).toEqual([]);
  });

  it("a reload of A that lands after the switch never replaces B's detail", async () => {
    net.details.A = detailOf('A', 'Ana');
    net.details.B = detailOf('B', 'Beto');
    const view = render(BookingDetailDrawer, props('A'));
    const noShow = await view.findByRole('button', { name: 'Mark no-show' });

    const reloadA = deferred<void>();
    net.hold.A = reloadA;
    await fireEvent.click(noShow);
    await waitFor(() => expect(net.writes).toEqual(['PATCH /api/scheduling/bookings/A']));
    // A's post-write reload is now in flight; the user moves on to B.
    await waitFor(() => expect(net.gets.filter((u) => u.endsWith('/A'))).toHaveLength(2));
    await view.rerender(props('B'));
    await waitFor(() => expect(view.container.textContent).toContain('Beto'));

    reloadA.resolve();
    await new Promise((r) => setTimeout(r, 0));
    await waitFor(() => expect(view.container.textContent).toContain('Beto'));
    expect(view.container.textContent).not.toContain('Ana');
  });

  it('a page refresh does not re-open the booking, although `fetch` itself reads page data', async () => {
    net.details.a = detailOf('a', 'Ana');
    const plain = globalThis.fetch;
    vi.stubGlobal('fetch', (...args: Parameters<typeof fetch>) => {
      void page.data.refreshed;
      return plain(...args);
    });
    page.data = { refreshed: 1 };
    const view = render(BookingDetailDrawer, props('a'));
    await view.findByText('Ana');
    await tick();
    const reads = () => net.gets.filter((url) => url.endsWith('/a')).length;
    const before = reads();
    page.data = { refreshed: 2 };
    await tick();
    expect(reads()).toBe(before);
    expect(view.getByText('Ana')).toBeTruthy();
    page.data = {};
  });

  it('completing a visit leaves no-show and completed members alone (FR-012b)', async () => {
    const member = (id: string, seq: number, status: string) => ({
      id,
      seq,
      eventTypeId: `et-${id}`,
      eventTypeTitle: `Service ${id}`,
      productId: null,
      minutes: 30,
      status,
      paid: false,
      price: null,
      paidAmount: 0,
      currency: null,
      funding: 'cash',
      ticketIds: [],
      referenced: [],
    });
    net.details.V1 = detailOf('V1', 'Ana', {
      visit: {
        groupId: 'g1',
        members: [
          member('V1', 0, 'accepted'),
          member('V2', 1, 'no_show'),
          member('V3', 2, 'completed'),
          member('V4', 3, 'cancelled'),
        ],
      },
    });
    const view = render(BookingDetailDrawer, props('V1'));
    await fireEvent.click(await view.findByRole('button', { name: 'Mark completed' }));
    await waitFor(() => expect(net.gets.some((u) => u.endsWith('/complete'))).toBe(true));
    const read = net.gets.filter((u) => u.endsWith('/complete'));
    expect(read).toEqual(['/api/scheduling/bookings/V1/complete']);
    // Confirming completes that member only, echoing the revision it was shown.
    const posted: unknown[] = [];
    net.writeReply = (method, url, body) => {
      posted.push([url, body]);
      return Response.json({
        ok: true,
        entryId: null,
        stockWarning: { code: 'negative_stock', message: 'not enough vials' },
      });
    };
    const dialog = await view.findByRole('dialog', { name: 'Complete appointment' });
    const confirm = within(dialog).getByRole('button', { name: 'Mark completed' });
    await waitFor(() => expect(confirm.hasAttribute('disabled')).toBe(false));
    await fireEvent.click(confirm);
    await waitFor(() =>
      expect(view.queryByRole('dialog', { name: 'Complete appointment' })).toBeNull(),
    );
    // The whole visit is that one request: no visit-wide status call after it.
    expect(posted).toEqual([
      [
        '/api/scheduling/bookings/V1/complete',
        expect.objectContaining({ completionRevision: 'c1.rev' }),
      ],
    ]);
    // A shortage is the first thing the drawer says, above the new status.
    const alert = await view.findByRole('alert');
    expect(alert.textContent).toContain('not enough vials');
    expect(alert).toBe(view.container.ownerDocument.querySelector('.drawer')?.firstElementChild);
  });

  it('shows what a completed service is missing until a person closes it', async () => {
    const items = [{ itemName: 'Vial', unit: 'unit', needed: 3, left: 2, deducted: 2, missing: 1 }];
    net.details.A = detailOf('A', 'Ana', { stockShortages: [{ bookingId: 'A', items }] });
    const view = render(BookingDetailDrawer, props('A'));
    const alert = await view.findByRole('alert', { name: 'Missing stock' });
    // Everyone sees what is missing; only a stock editor can close it.
    expect(within(alert).queryByRole('button', { name: 'Mark as resolved' })).toBeNull();
    page.data = { ...page.data, permissions: { permissions: ['stock:edit'] } };
    onTestFinished(() => void (page.data = { ...page.data, permissions: null }));
    await tick();
    expect(alert.textContent).toContain('needs 3 unit, 2 left in stock. 2 deducted, 1 missing.');
    await fireEvent.click(within(alert).getByRole('button', { name: 'Mark as resolved' }));
    const dialog = await view.findByRole('alertdialog', {
      name: 'Mark the missing stock as resolved?',
    });
    net.details.A = detailOf('A', 'Ana', { stockShortages: [] });
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Mark as resolved' }));
    await waitFor(() => expect(view.queryByRole('alert', { name: 'Missing stock' })).toBeNull());
    expect(net.writes).toEqual(['POST /api/stock/shortages/A']);
  });

  it('the resolve dialog closes when the drawer moves to another appointment', async () => {
    const items = [{ itemName: 'Vial', unit: 'unit', needed: 3, left: 2, deducted: 2, missing: 1 }];
    for (const id of ['A', 'B'])
      net.details[id] = detailOf(id, id, { stockShortages: [{ bookingId: id, items }] });
    page.data = { ...page.data, permissions: { permissions: ['stock:edit'] } };
    onTestFinished(() => void (page.data = { ...page.data, permissions: null }));
    const view = render(BookingDetailDrawer, props('A'));
    const open = { name: 'Mark as resolved' };
    await fireEvent.click(await view.findByRole('button', open));
    await view.findByRole('alertdialog');
    await view.rerender(props('B'));
    await waitFor(() => expect(view.queryByRole('alertdialog')).toBeNull());
    await fireEvent.click(await view.findByRole('button', open));
    const dialog = await view.findByRole('alertdialog');
    await fireEvent.click(within(dialog).getByRole('button', open));
    await waitFor(() => expect(net.writes).toEqual(['POST /api/stock/shortages/B']));
  });

  it('startInReschedule opens the time editor once the detail has loaded, and only once', async () => {
    net.details.A = detailOf('A', 'Ana');
    const view = render(BookingDetailDrawer, { ...props('A'), startInReschedule: true });
    await waitFor(() => expect(view.container.querySelector('.edit-box')).not.toBeNull());
    // Closing the editor is not undone by the still-true flag.
    await fireEvent.click(
      view.container.querySelector('.edit-box .row:last-child button:last-child')!,
    );
    expect(view.container.querySelector('.edit-box')).toBeNull();
  });

  it('without startInReschedule the editor stays closed', async () => {
    net.details.A = detailOf('A', 'Ana');
    const view = render(BookingDetailDrawer, props('A'));
    await view.findByRole('button', { name: 'Mark no-show' });
    expect(view.container.querySelector('.edit-box')).toBeNull();
  });
});

describe('reminder follow-up (spec 139)', () => {
  const reconfirm = (over: Record<string, unknown> = {}) => ({
    id: 'case-1',
    open: true,
    agentState: 'done',
    result: 'declined',
    closeAction: null,
    contactId: null,
    masked: false,
    events: [],
    ...over,
  });

  it('an open follow-up shows "To reconfirm" beside the status and the section; the status stays', async () => {
    net.details.A = detailOf('A', 'Ana', { reconfirm: reconfirm() });
    const view = render(BookingDetailDrawer, props('A'));
    await view.findByRole('button', { name: 'Mark no-show' });
    expect(view.getByText('To reconfirm')).toBeTruthy();
    expect(view.getByText('Reminder follow-up')).toBeTruthy();
    expect(view.getByText("Doesn't want to continue")).toBeTruthy();
    // The appointment keeps its own status badge.
    expect(view.container.querySelector('.head-badges')?.textContent).toMatch(
      /Confirmed|Accepted/i,
    );
  });

  it("Reschedule in the section opens the drawer's time editor and writes nothing", async () => {
    net.details.A = detailOf('A', 'Ana', { reconfirm: reconfirm() });
    const view = render(BookingDetailDrawer, props('A'));
    await view.findByRole('button', { name: 'Mark no-show' });
    await fireEvent.click(view.getByRole('button', { name: 'Reschedule' }));
    expect(view.container.querySelector('.edit-box')).not.toBeNull();
    expect(net.writes).toEqual([]);
  });

  it('a closed follow-up shows the result but no badge; no follow-up shows neither', async () => {
    net.details.A = detailOf('A', 'Ana', {
      reconfirm: reconfirm({ open: false, result: 'rescheduled', closeAction: 'agent' }),
    });
    net.details.B = detailOf('B', 'Beto');
    const a = render(BookingDetailDrawer, props('A'));
    await a.findByRole('button', { name: 'Mark no-show' });
    expect(a.queryByText('To reconfirm')).toBeNull();
    expect(a.getByText(/Rescheduled by the agent to/)).toBeTruthy();
    cleanup();
    const b = render(BookingDetailDrawer, props('B'));
    await b.findByRole('button', { name: 'Mark no-show' });
    expect(b.queryByText('To reconfirm')).toBeNull();
    expect(b.queryByText('Reminder follow-up')).toBeNull();
  });
});

describe('an appointment that cannot be read (deep link to a deleted or other-org id)', () => {
  it('a 404 shows the "could not be loaded" message, not the status number', async () => {
    const view = render(BookingDetailDrawer, props('gone'));
    await view.findByText('This appointment could not be loaded.');
    expect(view.container.textContent).not.toContain('404');
  });
});

describe('a refused write says why, never a status number (spec 158)', () => {
  const ENGLISH_403 = { error: 'You do not have permission to perform this action.' };
  const member = (id: string, seq: number) => ({
    id,
    seq,
    eventTypeId: `et-${id}`,
    eventTypeTitle: `Service ${id}`,
    productId: null,
    minutes: 30,
    status: 'accepted',
    paid: false,
    price: null,
    paidAmount: 0,
    currency: null,
    funding: 'cash',
    ticketIds: [],
    referenced: [],
  });
  const mountVisit = async () => {
    net.details.V1 = detailOf('V1', 'Ana', {
      visit: { groupId: 'g1', members: [member('V1', 0), member('V2', 1)] },
      products: [{ productId: 'p1', name: 'Crema', unitPrice: 10, qty: 1, paid: false }],
    });
    const view = render(BookingDetailDrawer, props('V1'));
    await view.findByRole('button', { name: 'Actions for Service V1' });
    return view;
  };
  const reply = (status: number, body: unknown) => () => Response.json(body, { status });
  const errLine = (view: Awaited<ReturnType<typeof mountVisit>>) =>
    waitFor(() => {
      const bad = view.container.querySelector('.bad');
      expect(bad).not.toBeNull();
      return bad!.textContent!.trim();
    });
  const chooseServiceAction = async (
    view: Awaited<ReturnType<typeof mountVisit>>,
    serviceId: string,
    action: string,
  ) => {
    const name = `Actions for Service ${serviceId}`;
    const opener = view.getByRole('button', { name });
    opener.focus();
    await fireEvent.click(opener);
    const menu = await view.findByRole('menu', { name });
    await waitFor(() => expect(menu.ownerDocument.activeElement).toBe(menu));
    const item = within(menu).getByRole('menuitem', { name: action });
    await fireEvent.pointerDown(item, { pointerType: 'touch' });
    await fireEvent.click(item);
  };
  const removeService = async (view: Awaited<ReturnType<typeof mountVisit>>) => {
    await chooseServiceAction(view, 'V2', 'Remove');
    const dialog = await view.findByRole('alertdialog');
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }));
    return dialog;
  };

  it('reorder refused with 403 reads "no permission"', async () => {
    const view = await mountVisit();
    net.writeReply = reply(403, ENGLISH_403);
    await chooseServiceAction(view, 'V1', 'Move down');
    expect(await errLine(view)).toBe("You don't have permission for this.");
    expect(view.container.textContent).not.toContain('403');
  });

  it.each([
    [
      '409 referenced',
      409,
      { error: 'referenced', references: ['ticket'], message: 'x' },
      'Already paid, invoiced or consumed — cancel it or separate it instead',
    ],
    [
      '409 last_service',
      409,
      { error: 'last_service', message: 'x' },
      'An appointment must keep at least one service.',
    ],
    ['403', 403, ENGLISH_403, "You don't have permission for this."],
  ])(
    'remove service refused with %s shows its own reason in the dialog',
    async (_n, status, body, text) => {
      const view = await mountVisit();
      net.writeReply = reply(status, body);
      const dialog = await removeService(view);
      await waitFor(() =>
        expect(dialog.querySelector('[role="alert"]')?.textContent?.trim()).toBe(text),
      );
    },
  );

  it('remove product refused with 500 reads the generic sentence', async () => {
    const view = await mountVisit();
    net.writeReply = reply(500, { message: 'Internal Error' });
    await fireEvent.click(view.getByRole('button', { name: 'Remove' }));
    expect(await errLine(view)).toBe('The change could not be saved. Please try again.');
  });

  const mountCompleted = async (canUndoComplete: boolean) => {
    net.details.V1 = detailOf('V1', 'Ana', {
      visit: {
        groupId: 'g1',
        members: [member('V1', 0), { ...member('V2', 1), status: 'completed' }],
      },
    });
    const view = render(BookingDetailDrawer, { ...props('V1'), canUndoComplete });
    await view.findByRole('button', { name: 'Actions for Service V2' });
    return view;
  };

  it.each([
    [{ outcome: 'slot', stock: 'returned' }, 'back at its time', true],
    [{ outcome: 'tray', stock: 'none' }, 'returned to the tray', false],
    [{ outcome: 'slot', stock: 'partly_counted' }, 'Part of the stock went back', false],
  ])(
    'undo completion: DELETE on that service, then says where it went (%o)',
    async (reply, where, stockBack) => {
      const view = await mountCompleted(true);
      net.writeReply = () => Response.json(reply);
      await chooseServiceAction(view, 'V2', 'Undo completion');
      const dialog = await view.findByRole('alertdialog');
      await fireEvent.click(within(dialog).getByRole('button', { name: 'Undo completion' }));
      const status = await waitFor(() => view.getByText(new RegExp(where)));
      expect(status.textContent!.includes('stock it recorded went back')).toBe(stockBack);
      expect(net.writes).toEqual(['DELETE /api/scheduling/bookings/V2/complete']);
    },
  );

  it('undo completion refused shows the server reason in the dialog', async () => {
    const view = await mountCompleted(true);
    net.writeReply = reply(409, { error: 'counted_stock', message: 'Counted already.' });
    await chooseServiceAction(view, 'V2', 'Undo completion');
    const dialog = await view.findByRole('alertdialog');
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Undo completion' }));
    await waitFor(() =>
      expect(dialog.querySelector('[role="alert"]')?.textContent?.trim()).toBe('Counted already.'),
    );
  });

  it('undo completion is offered only on completed services, and only with the permission', async () => {
    const view = await mountCompleted(false);
    const opener = view.getByRole('button', { name: 'Actions for Service V2' });
    await fireEvent.click(opener);
    const menu = await view.findByRole('menu', { name: 'Actions for Service V2' });
    expect(within(menu).queryByRole('menuitem', { name: 'Undo completion' })).toBeNull();
    cleanup();
    const allowed = await mountCompleted(true);
    await fireEvent.click(allowed.getByRole('button', { name: 'Actions for Service V1' }));
    const v1 = await allowed.findByRole('menu', { name: 'Actions for Service V1' });
    expect(within(v1).queryByRole('menuitem', { name: 'Undo completion' })).toBeNull();
  });

  it('separate on a network failure reads the generic sentence, not "Failed to fetch"', async () => {
    const view = await mountVisit();
    net.throws = true;
    await chooseServiceAction(view, 'V1', 'Separate into its own appointment');
    expect(await errLine(view)).toBe('The change could not be saved. Please try again.');
  });
});
