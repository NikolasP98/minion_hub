// @vitest-environment happy-dom
/** What the summary must never get wrong: the total, a missing price, and what stops the staff. */
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render } from '@testing-library/svelte';
import type { VisitRow } from '../visit';
import AppointmentSummary from './AppointmentSummary.svelte';

const row = (id: string, price: number | null, extra: Partial<VisitRow> = {}): VisitRow => ({
  id,
  eventTypeId: id,
  title: id,
  minutes: 30,
  status: 'accepted',
  paid: false,
  price,
  paidAmount: 0,
  currency: 'PEN',
  funding: 'cash',
  referenced: [],
  ...extra,
});
const show = (
  rows: VisitRow[],
  detail: object = {},
  closed: string | null = null,
  today = '2026-09-08',
) =>
  render(AppointmentSummary, {
    detail: {
      booking: {
        status: rows[0].status,
        startTime: '2026-09-08T20:00:00Z',
        endTime: '2026-09-08T21:00:00Z',
        attendeeName: 'Valeria R.',
      },
      contact: null,
      visit: null,
      products: [],
      tickets: [],
      plan: null,
      ...detail,
    },
    rows,
    timeZone: 'America/Lima',
    today,
    currency: 'PEN',
    closed,
  } as never).container.textContent!.replace(/\s+/g, ' ');

afterEach(cleanup);

describe('appointment summary', () => {
  it('lists every service with one total, leaving out a cancelled one', () => {
    const text = show([
      row('Peel', 100),
      row('Botox', 250),
      row('Laser', 70, { status: 'cancelled' }),
    ]);
    expect(text).toContain('Laser Cancelled');
    expect(text).toMatch(/Total \S*\s?350\.00/);
  });

  it('always says the date, and the year when it is another one', () => {
    expect(show([row('Peel', 100)])).toMatch(/Today, Tue, Sep 8 at 15:00 – 16:00/);
    cleanup();
    expect(show([row('Peel', 100)], {}, null, '2025-12-31')).toContain('Tue, Sep 8, 2026 at 15:00');
  });

  it('says a price is missing, never zero, and gives no total then', () => {
    expect(show([row('Peel', null)])).toMatch(/No price set/);
    cleanup();
    const text = show([row('Peel', null), row('Botox', 250)]);
    expect(text).toContain('No total');
    expect(text).not.toMatch(/\b0\.00/);
  });

  it('keeps what is already paid, a closed agenda and a cancelled visit in sight', () => {
    const tickets = [{ status: 'submitted', lineTotal: '80.00', currency: 'PEN' }];
    expect(show([row('Peel', 100)], { tickets }, 'Holiday')).toMatch(
      /Agenda closed: Holiday.*Paid \S*\s?80\.00/,
    );
    cleanup();
    expect(show([row('Peel', 100, { status: 'cancelled' })])).toContain('Cancelled');
  });
});
