import { describe, expect, it } from 'vitest';
import type { CartLine, SellCartSellable } from './SellCart.svelte';
import {
  appointmentChoicesFor,
  billSessionOnCart,
  type CartAppointment,
} from './sell-appointments';

/** Spec 133 US1/US2: the cart charges the appointment the client already has. */
const svc = (
  productId = 'p-faf',
  kind: SellCartSellable['kind'] = 'service',
): SellCartSellable => ({
  productId,
  code: productId,
  name: 'Afinamiento Facial',
  category: null,
  unitPrice: 180,
  active: true,
  kind,
  stockQty: null,
  hasMapping: true,
});
const line = (over: Partial<CartLine> = {}): CartLine => ({
  sellable: svc(),
  qty: '1',
  unitPrice: '180',
  discount: '0',
  ...over,
});
const appt = (bookingId: string, startTime: string, productId = 'p-faf'): CartAppointment => ({
  bookingId,
  productId,
  startTime,
  status: 'accepted',
});

describe('billSessionOnCart', () => {
  it('billing a session on a booked line converts it, adds none', () => {
    const booked = line({ bookingId: 'b-1' });
    const gift = line({ sellable: svc('p-faja', 'product'), unitPrice: '0', bookingId: 'b-1' });
    const out = billSessionOnCart([booked, gift], svc(), { id: 'r-1', bookingId: null });
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({
      bookingId: 'b-1',
      redemptionId: 'r-1',
      unitPrice: 0,
      discount: 0,
    });
    expect(out[1]).toBe(gift);
  });

  it('a session drawn at booking converts the line of THAT booking', () => {
    const other = line({ bookingId: 'b-2' });
    const mine = line({ bookingId: 'b-1' });
    const out = billSessionOnCart([other, mine], svc(), { id: 'r-1', bookingId: 'b-1' });
    expect(out).toHaveLength(2);
    expect(out[1]).toMatchObject({ bookingId: 'b-1', redemptionId: 'r-1' });
    expect(out[0]).toBe(other);
  });

  it('no booked line for the service → prepends a new session line (today)', () => {
    const catalog = line();
    const out = billSessionOnCart([catalog], svc(), { id: 'r-1', bookingId: null });
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ redemptionId: 'r-1', bookingId: null, unitPrice: 0 });
    expect(out[1]).toBe(catalog);
  });

  it('a booked line that already carries a session is not converted again', () => {
    const billed = line({ bookingId: 'b-1', redemptionId: 'r-0', unitPrice: 0 });
    const out = billSessionOnCart([billed], svc(), { id: 'r-1', bookingId: null });
    expect(out).toHaveLength(2);
  });
});

describe('appointmentChoicesFor', () => {
  const now = new Date('2026-11-18T23:00:00Z');
  it('offers the client’s appointments for the line’s service, closest first', () => {
    const far = appt('b-far', '2026-11-25T15:00:00Z');
    const near = appt('b-near', '2026-11-18T22:15:00Z');
    const other = appt('b-other', '2026-11-18T22:00:00Z', 'p-botox');
    expect(
      appointmentChoicesFor(line(), [far, other, near], [line()], now).map((a) => a.bookingId),
    ).toEqual(['b-near', 'b-far']);
  });

  it('once one line takes an appointment, another line no longer offers it', () => {
    const a = appt('b-1', '2026-11-18T22:15:00Z');
    const taken = line({ bookingId: 'b-1' });
    expect(appointmentChoicesFor(line(), [a], [taken, line()], now)).toEqual([]);
  });

  it('nothing for a booked line, a product, an instalment, or no appointments', () => {
    const a = appt('b-1', '2026-11-18T22:15:00Z');
    expect(appointmentChoicesFor(line({ bookingId: 'b-9' }), [a], [], now)).toEqual([]);
    expect(
      appointmentChoicesFor(line({ sellable: svc('p-faf', 'product') }), [a], [], now),
    ).toEqual([]);
    expect(appointmentChoicesFor(line({ planId: 'pl-1' }), [a], [], now)).toEqual([]);
    expect(appointmentChoicesFor(line(), [], [], now)).toEqual([]);
  });
});
