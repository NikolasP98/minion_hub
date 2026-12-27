import { describe, expect, it } from 'vitest';
import { resolvePeriodWindow } from './period';
import {
  chooseSource,
  closedMonthSwitched,
  cutWindow,
  readSalesSource,
  sourceOfMonth,
  type SourceEntry,
} from './sales-source';

const till = (from: string, taxRate = 0.18): SourceEntry => ({ from, source: 'till', taxRate });
const invoices = (from: string): SourceEntry => ({ from, source: 'invoices' });

describe('reading the stored list', () => {
  it('reads nothing as invoices for every month', () => {
    for (const stored of [null, undefined, []]) expect(readSalesSource(stored)).toEqual([]);
    expect(sourceOfMonth([], '2026-05')).toEqual({ source: 'invoices' });
  });

  it('gives the entries back in one fixed key order', () => {
    const stored = [{ taxRate: 0.18, source: 'till', from: '2026-05' }];
    expect(JSON.stringify(readSalesSource(stored))).toBe(JSON.stringify([till('2026-05')]));
  });

  it.each<[string, unknown]>([
    ['no list', { from: '2026-05' }],
    ['an impossible month', [till('2026-13')]],
    ['an unknown source', [{ from: '2026-05', source: 'bank' }]],
    ['a till without its tax rate', [{ from: '2026-05', source: 'till' }]],
    ['a tax rate of 100%', [till('2026-05', 1)]],
    ['months out of order', [till('2026-05'), invoices('2026-04')]],
    ['a month twice', [till('2026-05'), invoices('2026-05')]],
  ])('refuses %s instead of guessing', (_name, stored) => {
    expect(() => readSalesSource(stored)).toThrow('sales source');
  });
});

describe('choosing a source', () => {
  it('applies from its month on and leaves earlier months alone', () => {
    const list = chooseSource([], 'till', '2026-05', 0.18);
    expect(list).toEqual([till('2026-05')]);
    expect(sourceOfMonth(list, '2026-04').source).toBe('invoices');
    expect(sourceOfMonth(list, '2026-05')).toEqual({ source: 'till', taxRate: 0.18 });
    expect(sourceOfMonth(list, '2027-01').source).toBe('till');
  });

  it('goes back to invoices, from the same month or a later one', () => {
    expect(chooseSource([till('2026-05')], 'invoices', '2026-05', 0.18)).toEqual([]);
    expect(chooseSource([till('2026-05')], 'invoices', '2026-07', 0.18)).toEqual([
      till('2026-05'),
      invoices('2026-07'),
    ]);
  });

  it('replaces every later entry', () => {
    const list = [till('2026-05'), invoices('2026-07'), till('2026-09')];
    expect(chooseSource(list, 'till', '2026-03', 0.18)).toEqual([till('2026-03')]);
    expect(chooseSource(list, 'invoices', '2026-04', 0.18)).toEqual([]);
  });

  it('stores nothing for a choice that changes nothing', () => {
    expect(chooseSource([till('2026-05')], 'till', '2026-08', 0.18)).toEqual([till('2026-05')]);
    expect(chooseSource([], 'invoices', '2026-08', 0.18)).toEqual([]);
  });

  it('takes a changed tax rate only when the till is chosen again', () => {
    expect(chooseSource([till('2026-05')], 'till', '2026-08', 0.1)).toEqual([
      till('2026-05'),
      till('2026-08', 0.1),
    ]);
  });
});

describe('closed months', () => {
  const after = [till('2026-05')];
  it('allows a change after the closed month and refuses one at or before it', () => {
    expect(closedMonthSwitched([], after, ['2026-04'])).toBeNull();
    expect(closedMonthSwitched([], after, ['2026-05'])).toBe('2026-05');
    expect(closedMonthSwitched([], after, ['2026-07', '2026-06', '2026-04'])).toBe('2026-06');
  });

  it('counts a changed tax rate as a change, and an unchanged month as none', () => {
    expect(closedMonthSwitched(after, [till('2026-05', 0.1)], ['2026-05'])).toBe('2026-05');
    expect(closedMonthSwitched(after, [...after, invoices('2026-08')], ['2026-06'])).toBeNull();
  });
});

describe('cutting a window', () => {
  it('is one part when nothing changes inside it', () => {
    const window = { from: '2026-01-15', to: '2026-04-30' };
    expect(cutWindow([], window)).toEqual([{ ...window, source: 'invoices' }]);
    expect(cutWindow([till('2026-05')], window)).toEqual([{ ...window, source: 'invoices' }]);
    expect(cutWindow([till('2026-01')], window)).toEqual([
      { ...window, source: 'till', taxRate: 0.18 },
    ]);
  });

  it('cuts on the first day of the month, in a zone behind UTC, without gap or overlap', () => {
    const parts = cutWindow([till('2026-05'), invoices('2026-07')], {
      from: '2026-04-10',
      to: '2026-07-01',
    });
    expect(parts).toEqual([
      { from: '2026-04-10', to: '2026-04-30', source: 'invoices' },
      { from: '2026-05-01', to: '2026-06-30', source: 'till', taxRate: 0.18 },
      { from: '2026-07-01', to: '2026-07-01', source: 'invoices' },
    ]);
    const instants = parts.map((part) =>
      resolvePeriodWindow({ ...part, bucket: 'month' }, 'America/Lima'),
    );
    expect(instants[1].from).toBe('2026-05-01T05:00:00.000Z');
    expect(instants[0].to).toBe(instants[1].from);
    expect(instants[1].to).toBe(instants[2].from);
  });
});
