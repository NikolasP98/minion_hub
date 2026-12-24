// @vitest-environment happy-dom
/**
 * The calendar as a day filter and a time picker for its host, and the appointment form that
 * takes its time from there. Both are opt-in: without the props nothing changes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { page } from '$app/state';
import {
  EVENT_TYPES,
  FIXTURE_DAY,
  FIXTURE_TIME_ZONE,
  RESOURCES,
} from '../../../../tests/fixtures/mobile-composition/seed';
import AppointmentForm from './AppointmentForm.svelte';
import BookingCalendar from './BookingCalendar.svelte';

const at = (time: string) => new Date(`${FIXTURE_DAY}T${time}:00-05:00`).toISOString();
const SLOTS = [
  { start: at('10:00'), end: at('11:00') },
  { start: at('15:00'), end: at('16:00') },
];
let requests: { url: string; body: unknown }[];

beforeEach(() => {
  requests = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      requests.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null });
      return url.includes('/slots?')
        ? Response.json({ slots: SLOTS })
        : new Response(null, { status: 404 });
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  page.data = {};
});

const calendar = (props: Record<string, unknown> = {}) =>
  render(BookingCalendar, {
    view: 'week',
    date: FIXTURE_DAY,
    timeZone: FIXTURE_TIME_ZONE,
    mutationScope: 'org-a',
    bookings: [],
    resources: RESOURCES,
    eventTypes: EVENT_TYPES,
    kinds: [],
    onview: vi.fn(),
    ondate: vi.fn(),
    onopen: vi.fn(),
    ...props,
  } as never);

describe('BookingCalendar for a host that filters by day or asks for a time', () => {
  it('the day name is a toggle only when the host asks for it', async () => {
    expect(calendar().container.querySelector('.head-day')).toBeNull();
    cleanup();
    const onday = vi.fn();
    const { container } = calendar({ onday, selectedDay: FIXTURE_DAY });
    const pressed = container.querySelectorAll<HTMLElement>('.head-day[aria-pressed="true"]');
    expect(pressed).toHaveLength(1);
    expect(container.querySelectorAll('.col.is-day-selected')).toHaveLength(1);
    await fireEvent.click(pressed[0]);
    expect(onday).toHaveBeenCalledWith(FIXTURE_DAY);
  });

  it('a free time is a named button that reports its day and time', async () => {
    const onslot = vi.fn();
    calendar({ openSlots: SLOTS, onslot });
    await fireEvent.click(screen.getByRole('button', { name: /15:00$/ }));
    expect(onslot).toHaveBeenCalledWith(FIXTURE_DAY, '15:00', null);
  });

  it('a time that runs into closed hours is not offered; one that ends as they start is', () => {
    const closure = { id: 'c1', groupId: 'g1', groupSize: 1, reason: 'Viaje' };
    calendar({
      openSlots: SLOTS,
      onslot: vi.fn(),
      closures: [{ ...closure, start: at('11:00'), end: at('15:30') }],
    });
    expect(screen.getByRole('button', { name: /10:00$/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /15:00$/ })).toBeNull();
  });

  it('the picked time is drawn, and the view switcher can go', () => {
    const { container } = calendar({ pickedSlot: SLOTS[0], features: { viewSwitcher: false } });
    expect(container.querySelectorAll('.picked-slot')).toHaveLength(1);
    expect(screen.queryByRole('radiogroup')).toBeNull();
  });
});

describe('AppointmentForm with the host’s calendar', () => {
  const form = (props: Record<string, unknown> = {}) =>
    render(AppointmentForm, {
      eventTypes: [{ id: 'e1', title: 'Consulta', length: 60 }],
      resources: [],
      timeZone: FIXTURE_TIME_ZONE,
      mutationScope: 'pos:org-1',
      eventTypeId: 'e1',
      slotRange: { from: FIXTURE_DAY, to: '2026-09-12' },
      onbooked: vi.fn(),
      oncancel: vi.fn(),
      ...props,
    } as never);

  it('reads the free times of the visible days and draws no slot grid of its own', async () => {
    form();
    await waitFor(() => expect(requests.some((r) => r.url.includes('/slots?'))).toBe(true));
    const url = requests.find((r) => r.url.includes('/slots?'))!.url;
    expect(url).toContain('from=2026-09-08T05:00:00.000Z&to=2026-09-13T05:00:00.000Z');
    expect(screen.queryByRole('button', { name: '10:00' })).toBeNull();
    expect(screen.getByRole('status').textContent).toContain('calendar');
  });

  it('takes a free time from the calendar', async () => {
    const view = form();
    await waitFor(() => expect(requests.some((r) => r.url.includes('/slots?'))).toBe(true));
    await view.rerender({ pick: { day: FIXTURE_DAY, time: '15:00' } });
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('15:00'));
    expect(screen.getByRole('status').textContent).not.toContain('not published');
  });
});
