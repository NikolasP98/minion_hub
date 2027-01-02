// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';
import * as m from '$lib/paraglide/messages';
import BookingEditForm from './BookingEditForm.svelte';

const toastWarning = vi.hoisted(() => vi.fn());
const goto = vi.hoisted(() => vi.fn());
vi.mock('$lib/state/ui/toast.svelte', async (original) => ({
  ...(await original<typeof import('$lib/state/ui/toast.svelte')>()),
  toastWarning,
}));
vi.mock('$lib/access/can.svelte', async (original) => ({
  ...(await original<typeof import('$lib/access/can.svelte')>()),
  canAct: () => true,
}));
vi.mock('$lib/navigation', async (original) => ({
  ...(await original<typeof import('$lib/navigation')>()),
  goto,
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it.each([
  { before: true, after: false, warnings: 1 },
  { before: true, after: true, warnings: 0 },
  { before: false, after: false, warnings: 0 },
])('reports a removed plan link once: $before to $after', async ({ before, after, warnings }) => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) =>
      String(input) === '/api/scheduling/bookings/booking-a'
        ? Response.json({ ok: true, booking: { id: 'booking-a', hasPaymentPlan: after } })
        : Response.json([]),
    ),
  );
  render(BookingEditForm, {
    booking: {
      id: 'booking-a',
      title: null,
      notes: null,
      status: 'accepted',
      eventTypeId: 'type-a',
      productId: null,
      resourceId: 'resource-a',
      kindId: null,
      crmContactId: null,
      partyId: 'party-a',
      hasPaymentPlan: before,
      attendeeName: 'Fixture client',
      attendeeEmail: null,
      attendeePhone: null,
      invoiceId: null,
      invoiceLabel: null,
    },
    eventTypes: [{ id: 'type-a', title: 'Fixture service', productId: null, kindId: null }],
    resources: [],
  });
  await fireEvent.click(screen.getByRole('button', { name: m.common_save() }));
  await waitFor(() => expect(goto).toHaveBeenCalled());
  expect(toastWarning.mock.calls).toEqual(
    Array.from({ length: warnings }, () => [m.sched_plan_link_removed()]),
  );
});
