// @vitest-environment happy-dom
/**
 * Spec 133 on screen: the cart offers the appointment the client already has
 * (US2), and the schedule step offers it before booking a new one (US3).
 */
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('$lib/access/can.svelte', () => ({ canAct: () => true, canViewPath: () => true }));
const toastErrorMock = vi.hoisted(() => vi.fn());
vi.mock('$lib/state/ui/toast.svelte', () => ({ toastError: toastErrorMock }));

import SellCart, { type CartLine } from './SellCart.svelte';
import ScheduleStep from './ScheduleStep.svelte';

beforeEach(() => {
  vi.setSystemTime(new Date('2026-12-06T12:00:00Z'));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  toastErrorMock.mockClear();
});

const botox = {
  productId: 'p-botox',
  code: 'BTX',
  name: 'Botox',
  category: null,
  unitPrice: 900,
  active: true,
  kind: 'service' as const,
  stockQty: null,
  hasMapping: true,
};
const appt = (id: string, startTime: string) => ({
  bookingId: id,
  productId: 'p-botox',
  startTime,
  status: 'accepted',
});

describe('SellCart: charge the appointment the client already has (FR-002/FR-003)', () => {
  it('offers the closest appointment, links it on click, and the X unlinks it', async () => {
    const lines: CartLine[] = [{ sellable: botox, qty: '1', unitPrice: '900', discount: '0' }];
    const view = render(SellCart, {
      lines,
      settings: { allowPriceOverride: false },
      appointments: [appt('b-far', '2026-12-30T15:00:00Z'), appt('b-near', '2026-12-06T15:00:00Z')],
      timeZone: 'UTC',
    });

    const charge = view.getByRole('button', { name: /Charge the appointment on 12\/06/ });
    view.getByRole('button', { name: 'Another appointment' });
    await fireEvent.click(charge);

    await view.findByText(/Appointment on 12\/06/);
    expect(view.queryByRole('button', { name: /Charge the appointment/ })).toBeNull();

    await fireEvent.click(view.getByRole('button', { name: 'Remove the appointment' }));
    await view.findByRole('button', { name: /Charge the appointment on 12\/06/ });
  });

  it('"Another appointment" lists the rest and links the one picked', async () => {
    const view = render(SellCart, {
      lines: [{ sellable: botox, qty: '1', unitPrice: '900', discount: '0' }],
      settings: { allowPriceOverride: false },
      appointments: [appt('b-near', '2026-12-06T15:00:00Z'), appt('b-far', '2026-12-30T15:00:00Z')],
      timeZone: 'UTC',
    });
    await fireEvent.click(view.getByRole('button', { name: 'Another appointment' }));
    await fireEvent.click(view.getByRole('button', { name: /Appointment on 12\/30/ }));
    await view.findByText(/Appointment on 12\/30/);
  });

  it('a line handed over from the agenda shows its appointment with no X', () => {
    const view = render(SellCart, {
      lines: [{ sellable: botox, qty: '1', unitPrice: '900', discount: '0', bookingId: 'b-near' }],
      settings: { allowPriceOverride: false },
      appointments: [appt('b-near', '2026-12-06T15:00:00Z')],
      timeZone: 'UTC',
    });
    view.getByText(/Appointment on 12\/06/);
    expect(view.queryByRole('button', { name: 'Remove the appointment' })).toBeNull();
  });

  it('a product line is never offered an appointment', () => {
    const view = render(SellCart, {
      lines: [
        { sellable: { ...botox, kind: 'product' }, qty: '1', unitPrice: '900', discount: '0' },
      ],
      settings: { allowPriceOverride: false },
      appointments: [appt('b-near', '2026-12-06T15:00:00Z')],
      timeZone: 'UTC',
    });
    expect(view.queryByRole('button', { name: /Charge the appointment/ })).toBeNull();
  });
});

describe('ScheduleStep: "Use the appointment" before "Book new" (US3)', () => {
  it('links the line to the existing appointment and books none', async () => {
    let linked = false;
    const posts: { url: string; body: unknown }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === 'POST') {
          posts.push({ url, body: JSON.parse(String(init.body)) });
          linked = true;
          return Response.json({ booking: { id: 'b-near' }, created: false, linked: true });
        }
        return Response.json({
          ticket: { customerName: 'Ana', partyId: 'pt-1', status: 'submitted' },
          lines: [
            {
              id: 'l-1',
              kind: 'service',
              description: 'Botox',
              finProductId: 'p-botox',
              bookingId: linked ? 'b-near' : null,
              planId: null,
            },
          ],
          appointments: linked ? [] : [appt('b-near', '2026-12-06T15:00:00Z')],
        });
      }),
    );
    const view = render(ScheduleStep, {
      ticketId: 't-1',
      eventTypes: [],
      resources: [],
      stockEnabled: false,
      timeZone: 'UTC',
      mutationScope: 'org-1',
      onexit: () => {},
    });

    const use = await view.findByRole('button', { name: /Use the appointment on 12\/06/ });
    const bookNew = view.getByRole('button', { name: 'Book new' });
    // "Use the appointment" comes first (FigCraft frame 3).
    expect(use.compareDocumentPosition(bookNew) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    await fireEvent.click(use);
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toEqual({
      url: '/api/pos/tickets/t-1/schedule',
      body: { lineId: 'l-1', bookingId: 'b-near' },
    });
    await waitFor(() =>
      expect(view.queryByRole('button', { name: /Use the appointment/ })).toBeNull(),
    );
    expect(toastErrorMock).not.toHaveBeenCalled();
  });

  it('with no appointment for the service, only the usual "Book" shows', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          ticket: { customerName: 'Ana', partyId: 'pt-1', status: 'submitted' },
          lines: [
            {
              id: 'l-1',
              kind: 'service',
              description: 'Botox',
              finProductId: 'p-botox',
              bookingId: null,
              planId: null,
            },
          ],
          appointments: [],
        }),
      ),
    );
    const view = render(ScheduleStep, {
      ticketId: 't-1',
      eventTypes: [],
      resources: [],
      stockEnabled: false,
      timeZone: 'UTC',
      mutationScope: 'org-1',
      onexit: () => {},
    });
    await view.findByText('Botox');
    expect(view.queryByRole('button', { name: /Use the appointment/ })).toBeNull();
    expect(view.queryByRole('button', { name: 'Book new' })).toBeNull();
  });
});
