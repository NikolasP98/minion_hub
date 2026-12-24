import { describe, expect, it } from 'vitest';
import { dateKeyAddDays } from '$lib/time/zoned';
import {
  costInWindow,
  coveredDays,
  daysBetween,
  resolveResultWindow,
  type CostSpan,
} from './cost-allocation';

const once = (amount: number, from: string, to: string): CostSpan => ({
  amountCents: amount,
  cadence: 'once',
  coversFrom: from,
  coversTo: to,
});
const monthly = (amount: number, from: string, to: string | null = null): CostSpan => ({
  amountCents: amount,
  cadence: 'monthly',
  coversFrom: from,
  coversTo: to,
});
const eachDay = (cost: CostSpan, from: string, to: string) => {
  const out: number[] = [];
  for (let day = from; day <= to; day = dateKeyAddDays(day, 1)!)
    out.push(costInWindow(cost, day, day));
  return out;
};
const sum = (list: number[]) => list.reduce((a, b) => a + b, 0);

describe('cost share per day', () => {
  it('spreads 100.00 over three days as 33.33, 33.34 and 33.33', () => {
    expect(eachDay(once(10_000, '2026-03-01', '2026-03-03'), '2026-03-01', '2026-03-03')).toEqual([
      3333, 3334, 3333,
    ]);
  });

  it.each([
    ['2026-02-01', '2026-02-28', 28],
    ['2028-02-01', '2028-02-29', 29],
    ['2026-04-01', '2026-04-30', 30],
    ['2026-03-01', '2026-03-31', 31],
  ])('a monthly cost adds up to its exact amount in %s', (from, to, days) => {
    const cost = monthly(100_001, '2026-01-01');
    const shares = eachDay(cost, from, to);
    expect(shares).toHaveLength(days);
    expect(sum(shares)).toBe(100_001);
    expect(costInWindow(cost, from, to)).toBe(100_001);
  });

  it('counts only the days of a bill that fall inside the window', () => {
    const bill = once(31_000, '2026-03-01', '2026-03-31');
    expect(costInWindow(bill, '2026-03-12', '2026-03-12')).toBe(1000);
    expect(costInWindow(bill, '2026-03-30', '2026-04-15')).toBe(2000);
    expect(costInWindow(bill, '2026-04-01', '2026-04-30')).toBe(0);
  });

  it('a window across months counts each month on its own', () => {
    const rent = monthly(310_000, '2026-01-01');
    // 28 February = 310000/28 of its month; two March days = 10000 each; all of a middle month.
    expect(costInWindow(rent, '2026-02-28', '2026-03-02')).toBe(
      costInWindow(rent, '2026-02-28', '2026-02-28') + 20_000,
    );
    expect(costInWindow(rent, '2026-01-31', '2026-04-01')).toBe(
      sum(eachDay(rent, '2026-01-31', '2026-04-01')),
    );
  });

  it('a monthly cost starts and stops on its own dates', () => {
    const cost = monthly(310_000, '2026-03-01', '2026-04-30');
    expect(costInWindow(cost, '2026-01-01', '2026-12-31')).toBe(620_000);
    expect(costInWindow(cost, '2026-05-01', '2026-05-31')).toBe(0);
  });

  it('an empty window counts nothing, and a very long one stays exact', () => {
    expect(costInWindow(monthly(100, '2026-01-01'), '2026-03-02', '2026-03-01')).toBe(0);
    expect(costInWindow(monthly(100, '2000-01-01'), '0001-01-01', '2999-12-31')).toBe(
      100 * 12 * 1000,
    );
  });

  it('gives the worked example of the spec', () => {
    const costs = [
      monthly(310_000, '2026-03-01'),
      monthly(620_000, '2026-03-01'),
      once(31_000, '2026-03-01', '2026-03-31'),
      once(9_300, '2026-03-01', '2026-03-31'),
    ];
    const total = (from: string, to: string) => sum(costs.map((c) => costInWindow(c, from, to)));
    expect(total('2026-03-12', '2026-03-12')).toBe(31_300);
    expect(total('2026-03-01', '2026-03-31')).toBe(970_300);
    expect(total('2026-03-01', '2026-03-12')).toBe(375_600);
    expect(total('2026-03-13', '2026-03-31')).toBe(594_700);
  });
});

describe('days covered', () => {
  it('counts a day once when two costs of a type overlap', () => {
    expect(
      coveredDays(
        [
          once(1, '2026-03-01', '2026-03-10'),
          once(1, '2026-03-08', '2026-03-20'),
          once(1, '2026-04-01', '2026-04-02'),
        ],
        '2026-03-01',
        '2026-03-31',
      ),
    ).toBe(20);
    expect(coveredDays([monthly(1, '2026-03-01')], '2026-03-01', '2026-03-31')).toBe(31);
    expect(coveredDays([], '2026-03-01', '2026-03-31')).toBe(0);
  });
});

describe('the period of the result page', () => {
  const at = (query: string, today = '2026-03-12') =>
    resolveResultWindow(new URL(`https://hub.test/finances/result${query}`), today);

  it('opens on the current month, also for "all time" and for unusable dates', () => {
    const march = { from: '2026-03-01', to: '2026-03-31' };
    for (const query of [
      '',
      '?range=all',
      '?range=all&from=2026-01-01&to=2026-01-02',
      '?from=2026-01-01',
      '?from=2026-02-30&to=2026-03-01',
      '?from=nonsense&to=2026-03-01',
    ])
      expect(at(query)).toEqual(march);
  });

  it('keeps the picked days and turns a reversed pair around', () => {
    expect(at('?from=2026-01-05&to=2026-01-05')).toEqual({ from: '2026-01-05', to: '2026-01-05' });
    expect(at('?from=2026-02-05&to=2026-01-05')).toEqual({ from: '2026-01-05', to: '2026-02-05' });
  });

  it('counts both ends', () => {
    expect(daysBetween('2026-03-01', '2026-03-31')).toBe(31);
    expect(daysBetween('2026-03-01', '2026-03-01')).toBe(1);
  });
});
