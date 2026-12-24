import { describe, expect, it } from 'vitest';
import { closedMonthChanged, type CountedCost } from './closed-months';

const rent: CountedCost = {
  amountCents: 310_000,
  cadence: 'monthly',
  coversFrom: '2026-03-01',
  coversTo: null,
  typeId: 'rent',
  kind: 'fixed',
};
const bill = (coversFrom: string, coversTo: string, amountCents = 10_000): CountedCost => ({
  ...rent,
  cadence: 'once',
  coversFrom,
  coversTo,
  amountCents,
});
const march = ['2026-03'];

describe('closed months', () => {
  it('refuses a new cost that reaches a closed month and names the month', () => {
    expect(closedMonthChanged(null, bill('2026-03-20', '2026-04-10'), march)).toBe('2026-03');
    expect(closedMonthChanged(null, bill('2026-04-01', '2026-04-10'), march)).toBeNull();
    expect(closedMonthChanged(null, rent, ['2027-01', '2026-05'])).toBe('2026-05');
  });

  it('reads the first and last day of a month as that month in any time zone', () => {
    const zone = process.env.TZ;
    try {
      process.env.TZ = 'America/Lima';
      expect(closedMonthChanged(null, bill('2026-03-01', '2026-03-01'), ['2026-02'])).toBeNull();
      expect(closedMonthChanged(null, bill('2026-03-01', '2026-03-01'), march)).toBe('2026-03');
      expect(closedMonthChanged(null, bill('2026-03-31', '2026-03-31'), march)).toBe('2026-03');
    } finally {
      process.env.TZ = zone;
    }
  });

  it('lets a monthly cost end on the last closed day or later', () => {
    expect(closedMonthChanged(rent, { ...rent, coversTo: '2026-03-31' }, march)).toBeNull();
    expect(closedMonthChanged(rent, { ...rent, coversTo: '2026-06-30' }, march)).toBeNull();
    expect(closedMonthChanged(rent, { ...rent, coversTo: '2026-03-31' }, ['2026-04'])).toBe(
      '2026-04',
    );
  });

  it('refuses another amount, type, kind or spread of days, and a removal', () => {
    expect(closedMonthChanged(rent, { ...rent, amountCents: 1 }, march)).toBe('2026-03');
    expect(closedMonthChanged(rent, { ...rent, typeId: 'other' }, march)).toBe('2026-03');
    expect(closedMonthChanged(rent, { ...rent, kind: 'variable' }, march)).toBe('2026-03');
    expect(closedMonthChanged(rent, null, march)).toBe('2026-03');
    expect(
      closedMonthChanged(bill('2026-03-01', '2026-03-10'), bill('2026-03-01', '2026-03-20'), march),
    ).toBe('2026-03');
  });

  it('accepts a change that counts the same', () => {
    expect(closedMonthChanged(rent, { ...rent }, march)).toBeNull();
    expect(
      closedMonthChanged(
        { ...rent, coversTo: '2026-03-31' },
        bill('2026-03-01', '2026-03-31', 310_000),
        march,
      ),
    ).toBeNull();
  });
});
