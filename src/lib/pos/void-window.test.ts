import { expect, it } from 'vitest';
import { isPastVoidWindow, salePageRefusal, voidLastDay } from './void-window';

const LIMA = 'America/Lima';

it('counts calendar days from the day of the sale, in the time zone of the organization', () => {
  // 1 December 23:59 in Lima; already the 2nd in UTC.
  const sold = new Date('2026-12-02T04:59:00Z');
  expect(voidLastDay(sold, 7, LIMA)).toBe('2026-12-08');
  expect(voidLastDay(sold, 7, 'UTC')).toBe('2026-12-09');
  expect(voidLastDay(sold, 0, LIMA)).toBe('2026-12-01');
  expect(isPastVoidWindow('2026-12-08', new Date('2026-12-09T04:59:59Z'), LIMA)).toBe(false);
  expect(isPastVoidWindow('2026-12-08', new Date('2026-12-09T05:00:00Z'), LIMA)).toBe(true);
});

it('crosses a year and a daylight-saving change by calendar day', () => {
  expect(voidLastDay(new Date('2026-12-28T15:00:00Z'), 7, LIMA)).toBe('2027-01-04');
  expect(voidLastDay(new Date('2026-03-07T15:00:00Z'), 1, 'America/New_York')).toBe('2026-03-08');
});

it('names one refusal when several apply, the most binding first', () => {
  const sale = {
    periodLocked: true,
    reconciled: true,
    taxDocument: 'pending' as 'accepted' | 'pending' | null,
    inFuture: true,
    tooOld: true,
  };
  const order = [salePageRefusal(sale)];
  for (const solved of [
    { periodLocked: false },
    { reconciled: false },
    { taxDocument: null },
    { inFuture: false },
    { tooOld: false },
  ])
    order.push(salePageRefusal(Object.assign(sale, solved)));
  expect(order).toEqual([
    'period_locked',
    'reconciled',
    'emission_pending',
    'void_future_sale',
    'void_too_old',
    null,
  ]);
  expect(salePageRefusal({ ...sale, taxDocument: 'accepted' })).toBe('emitted');
});
