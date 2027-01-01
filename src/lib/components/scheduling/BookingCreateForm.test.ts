// @vitest-environment happy-dom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { page } from '$app/state';

vi.mock('$app/environment', async (importOriginal) => {
  const actual = await importOriginal<typeof import('$app/environment')>();
  return { ...actual, browser: true };
});

const gotoMock = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('$lib/navigation', () => ({ goto: gotoMock }));
vi.mock('$lib/components/scheduling/ServicePickerField.svelte', async () => ({
  default: (await import('./__fixtures__/BookingCreateServiceFieldStub.svelte')).default,
}));

const { default: BookingCreateForm } = await import('./BookingCreateForm.svelte');

const eventTypes = [
  {
    id: 'e1',
    title: 'Consulta',
    productId: 'p1',
    active: true,
    length: 30,
    kindId: null,
  },
];
const contact = {
  id: 'c1',
  partyId: 'party-1',
  name: 'Synthetic client',
  phone: '999999999',
};
const fetchMock = vi.fn();

beforeAll(() => {
  vi.stubGlobal('fetch', fetchMock);
});

beforeEach(() => {
  page.data = { permissions: { permissions: ['scheduling:edit'] } };
  page.url = new URL(
    'http://localhost/scheduling/bookings/new?date=2026-10-03',
  ) as unknown as typeof page.url;
  fetchMock.mockReset();
  gotoMock.mockClear();
});

afterEach(() => {
  cleanup();
  page.data = {};
});

function slotResponse() {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      slots: [{ start: '2026-10-03T14:00:00.000Z', end: '2026-10-03T14:30:00.000Z' }],
    }),
  } as unknown as Response;
}

describe('BookingCreateForm — submit readiness', () => {
  it.each([
    { name: 'writes after confirmation when working hours allow it', available: true },
    { name: 'keeps the entered time and controls when working hours refuse it', available: false },
  ])('$name', async ({ available }) => {
    const closure = {
      id: 'c1',
      start: '2026-10-03T14:00:00.000Z',
      end: '2026-10-03T19:00:00.000Z',
      reason: 'Studio maintenance',
    };
    const writes: Record<string, unknown>[] = [];
    fetchMock.mockImplementation(async (_input, init) => {
      if (init?.method !== 'POST')
        return Response.json({
          resourceIds: ['r1'],
          closures: [closure],
          slots: available ? [{ start: closure.end, end: '2026-10-03T19:30:00.000Z' }] : [],
        });
      writes.push(JSON.parse(String(init.body)));
      if (!writes.at(-1)?.confirmedClosureIds)
        return Response.json({ code: 'agenda_closed', closures: [closure] }, { status: 409 });
      return available
        ? Response.json({ booking: { id: 'b1' } }, { status: 201 })
        : Response.json(
            { message: 'That time is no longer available. Please pick another.' },
            { status: 409 },
          );
    });
    const view = render(BookingCreateForm, {
      props: {
        eventTypes,
        contact,
        resources: [{ id: 'r1', name: 'Fixture staff' }],
        timeZone: 'America/Lima',
        mutationScope: 'scheduling:org-1',
      },
    });
    await fireEvent.click(view.getByRole('button', { name: 'Select Consulta' }));
    const manualButton = await view.findByRole('button', { name: 'Book a closed time' });
    expect(Boolean(view.queryByRole('button', { name: '14:00' }))).toBe(available);
    expect(view.queryByRole('button', { name: '10:00' })).toBeNull();
    expect(view.getByText(/Studio maintenance/)).toBeTruthy();
    await fireEvent.click(manualButton);
    await fireEvent.input(view.getByLabelText('Start time'), { target: { value: '10:00' } });
    const slotReads = () =>
      fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/api/scheduling/slots?'))
        .length;
    const readsBeforeSubmit = slotReads();
    expect(readsBeforeSubmit).toBeGreaterThan(0);
    await fireEvent.click(view.getByRole('button', { name: 'Confirm booking' }));
    expect((await view.findByRole('alertdialog')).textContent).toContain('Studio maintenance');
    expect(writes).toEqual([
      expect.objectContaining({
        start: '2026-10-03T15:00:00.000Z',
        forceResourceId: 'r1',
        attendeeName: contact.name,
        eventTypeId: 'e1',
      }),
    ]);
    expect(gotoMock).not.toHaveBeenCalled();
    await fireEvent.click(view.getByRole('button', { name: 'Continue anyway' }));
    if (available) {
      await waitFor(() => expect(gotoMock).toHaveBeenCalledTimes(1));
    } else {
      expect((await view.findByRole('alert')).textContent).toContain(
        'That time is no longer available',
      );
      expect(view.getByLabelText('Start time')).toHaveProperty('value', '10:00');
      expect(view.getByRole('combobox', { name: 'Choose team members' })).toHaveProperty(
        'value',
        'r1',
      );
      expect(
        view.getByRole('checkbox', {
          name: 'Allow booking outside hours or over other appointments',
        }),
      ).toBeTruthy();
      expect(slotReads()).toBe(readsBeforeSubmit);
      expect(gotoMock).not.toHaveBeenCalled();
    }
    expect(writes[1]).toEqual({ ...writes[0], confirmedClosureIds: ['c1'] });
  });

  it('keeps one primary write in flight while a slot reload settles', async () => {
    let resolvePost!: (response: Response) => void;
    const post = new Promise<Response>((resolve) => {
      resolvePost = resolve;
    });
    fetchMock.mockImplementation((_input, init) =>
      init?.method === 'POST' ? post : Promise.resolve(slotResponse()),
    );
    const view = render(BookingCreateForm, {
      props: {
        eventTypes,
        contact,
        timeZone: 'America/Lima',
        mutationScope: 'scheduling:org-1',
      },
    });
    await fireEvent.click(view.getByRole('button', { name: 'Select Consulta' }));
    await fireEvent.click(await view.findByRole('button', { name: '09:00' }));

    const confirm = view.getByRole('button', { name: 'Confirm booking' }) as HTMLButtonElement;
    confirm.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    confirm.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await waitFor(() =>
      expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1),
    );

    const readsBeforeReload = fetchMock.mock.calls.filter(
      ([, init]) => init?.method !== 'POST',
    ).length;
    await fireEvent.change(view.container.querySelector('input[type="date"]')!, {
      target: { value: '2026-10-04' },
    });
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.filter(([, init]) => init?.method !== 'POST').length,
      ).toBeGreaterThan(readsBeforeReload),
    );
    expect(confirm.disabled).toBe(true);

    resolvePost({
      ok: true,
      status: 201,
      json: async () => ({ booking: { id: 'b1' } }),
    } as unknown as Response);
    await waitFor(() => expect(gotoMock).toHaveBeenCalledTimes(1));
    expect(confirm.disabled).toBe(true);
    confirm.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
  });

  it('does not navigate an acknowledged old-scope booking into the new scope', async () => {
    let resolvePost!: (response: Response) => void;
    const post = new Promise<Response>((resolve) => {
      resolvePost = resolve;
    });
    fetchMock.mockImplementation((_input, init) =>
      init?.method === 'POST' ? post : Promise.resolve(slotResponse()),
    );
    const baseProps = { eventTypes, contact };
    const view = render(BookingCreateForm, {
      props: {
        ...baseProps,
        timeZone: 'America/Lima',
        mutationScope: 'scheduling:org-1',
      },
    });
    await fireEvent.click(view.getByRole('button', { name: 'Select Consulta' }));
    await fireEvent.click(await view.findByRole('button', { name: '09:00' }));
    await fireEvent.click(view.getByRole('button', { name: 'Confirm booking' }));
    await waitFor(() =>
      expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1),
    );

    await view.rerender({
      ...baseProps,
      timeZone: 'Asia/Tokyo',
      mutationScope: 'scheduling:org-2',
    });
    resolvePost({
      ok: true,
      status: 201,
      json: async () => ({ booking: { id: 'old-b' } }),
    } as unknown as Response);

    await waitFor(() =>
      expect(view.getByRole('link', { name: 'Cancel' }).getAttribute('aria-disabled')).not.toBe(
        'true',
      ),
    );
    expect(gotoMock).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
  });
});

describe('actual assistant async fill cancellation', () => {
  it.each(['lookup', 'committed_add'] as const)(
    'does not select stale customer after %s awaits',
    async (variant) => {
      const { executeTool, hasTool } = await import('$lib/assistant/model-context');
      let release!: (value: Response) => void;
      fetchMock.mockImplementation((url, init) =>
        String(url).startsWith('/api/crm/parties')
          ? new Promise<Response>((resolve) => (release = resolve))
          : Promise.resolve(slotResponse()),
      );
      const view = render(BookingCreateForm, {
        props: { eventTypes, contact, timeZone: 'America/Lima', mutationScope: 'scheduling:org-1' },
      });
      await waitFor(() => expect(hasTool('fill_booking')).toBe(true));
      expect(view.getByText('Synthetic client')).toBeDefined();
      const controller = new AbortController();
      const result = executeTool(
        'fill_booking',
        variant === 'lookup' ? { client: 'Late fixture' } : { newClientName: 'Late fixture' },
        { signal: controller.signal },
      );
      await waitFor(() => expect(release).toBeDefined());
      controller.abort();
      release(
        Response.json(
          variant === 'lookup'
            ? [{ id: 'late-party', name: 'Late fixture', phone9: '999999998' }]
            : { contactId: 'late-contact', party: { id: 'late-party', phone9: '999999998' } },
        ),
      );
      expect(JSON.parse(await result)).toEqual({ error: 'canceled' });
      expect(view.getByText('Synthetic client')).toBeDefined();
      expect(view.queryByText('Late fixture')).toBeNull();
    },
  );
});

it.each(['lookup', 'create'] as const)(
  'actual accepted TTL expires during %s without applying late customer state or retrying a received write',
  async (variant) => {
    const { executeTool, hasTool } = await import('$lib/assistant/model-context');
    const { bindEffectLease } = await import('$lib/assistant/effect-lease');
    const { createAcceptedSurface, registerSubmittedRun, isRunCurrent, resetAcceptedRuns } =
      await import('$lib/assistant/accepted-runs');
    const { createPendingSubmissions } = await import('$lib/assistant/pending-submission');
    const { getPageContextRevision } = await import('$lib/assistant/page-context');
    const view = render(BookingCreateForm, {
      props: { eventTypes, contact, timeZone: 'America/Lima', mutationScope: 'scheduling:org-1' },
    });
    await waitFor(() => expect(hasTool('fill_booking')).toBe(true));
    const scope = {
      actorId: 'actor',
      orgId: 'org',
      agentId: 'fixture-agent',
      sessionKey: 'agent:fixture-agent:main',
    };
    const surface = createAcceptedSurface({ readScope: () => scope, followUp: async () => true });
    const pending = createPendingSubmissions();
    pending.setScope(scope);
    const turn = pending.begin(0, getPageContextRevision());
    const binding = registerSubmittedRun(turn.submissionId, { surface, pending: turn })!;
    let release!: (response: Response) => void;
    fetchMock.mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        }),
    );
    const lease = bindEffectLease({ signal: binding.controller.signal }, () =>
      isRunCurrent(binding),
    );
    try {
      const running = executeTool(
        'fill_booking',
        variant === 'lookup' ? { client: 'Late fixture' } : { newClientName: 'Late fixture' },
        { signal: binding.controller.signal, lease },
      );
      await waitFor(() => expect(release).toBeDefined());
      // Date.now changes without a timer/sweep; the awaited actual producer must check the lease.
      const clock = vi.spyOn(Date, 'now').mockReturnValue(binding.expiresAt + 1);
      release(
        Response.json(
          variant === 'lookup'
            ? [{ id: 'late-party', name: 'Late fixture' }]
            : { contactId: 'late-contact', party: { id: 'late-party', phone9: null } },
        ),
      );
      expect(JSON.parse(await running)).toEqual({ error: 'canceled' });
      clock.mockRestore();
      expect(view.getByText('Synthetic client')).toBeDefined();
      expect(view.queryByText('Late fixture')).toBeNull();
      expect(
        fetchMock.mock.calls.filter(
          ([url, init]) => url === '/api/crm/parties' && init?.method === 'POST',
        ),
      ).toHaveLength(variant === 'create' ? 1 : 0);
      expect(binding.controller.signal.aborted).toBe(true);
    } finally {
      vi.restoreAllMocks();
      surface.dispose();
      resetAcceptedRuns();
    }
  },
);
