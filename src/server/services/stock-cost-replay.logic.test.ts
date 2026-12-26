import { describe, expect, it } from 'vitest';
import type { DraftBasis, DraftScope } from './stock-cost-restatement-draft.logic';
import { deriveStockCostReplay, undoneIssueRefusal } from './stock-cost-replay.logic';
import { stockDecimal } from './stock-exact-decimal';
import { totalOperationalIssue } from './stock-cost-operational';

const item = 'item',
  origin = 'origin',
  destination = 'destination';
const date = (minute: number) => `2026-12-01T04:${minute.toString().padStart(2, '0')}:00.000001Z`;
const scope: DraftScope = {
  itemId: item,
  receiptId: 'receipt',
  receiptLineId: 'line1',
  fileId: 'synthetic',
  fileSha256: 'a'.repeat(64),
  approvedRate: '20',
};

function history(): DraftBasis {
  const entry = (id: string, type: string, time: number, status = 'submitted') => ({
    id,
    type,
    status,
    created_at: date(time),
    updated_at: date(status === 'cancelled' ? 4 : time),
    posted_at: date(time),
    physical_at: null,
    source_kind: null,
    source_id: null,
  });
  const line = (
    id: number,
    entry_id: string,
    qty: string,
    rate: string | null,
    from: string | null,
    to: string | null,
  ) => ({
    id: `line${id}`,
    item_id: item,
    entry_id,
    qty,
    rate,
    uom: 'unit',
    line_no: 1,
    from_warehouse_id: from,
    to_warehouse_id: to,
  });
  const movement = (
    id: number,
    entry_id: string,
    time: number,
    wh: string,
    qty: string,
    after: string,
    value: string,
  ) => ({
    id: String(id),
    item_id: item,
    entry_id,
    posted_at: date(time),
    warehouse_id: wh,
    qty_delta: qty,
    qty_after: after,
    value_delta: value,
    valuation_rate: '10',
  });
  const originFingerprint = '1'.repeat(64);
  const count = (
    adjustment_entry_id: string,
    time: number,
    system_qty: string,
    counted_qty: string,
  ) => ({
    id: 'count-' + adjustment_entry_id,
    line_id: 'count-line-' + adjustment_entry_id,
    backfill_of: adjustment_entry_id,
    metadata_sha256: originFingerprint,
    created_by: 'synthetic-owner',
    locked_by: 'synthetic-owner',
    locked_at: date(7),
    adjustment_entry_id,
    counted_at: date(time),
    item_id: item,
    warehouse_id: origin,
    status: 'locked',
    system_qty,
    counted_qty,
  });
  return {
    version: 'stock-cost-source-v4',
    timezone: 'America/Lima',
    items: [
      {
        id: item,
        uom: 'unit',
        is_stock_item: true,
        archived_at: null,
        valuation_method: 'moving_avg',
      },
    ],
    warehouses: [
      { id: origin, archived_at: null },
      { id: destination, archived_at: null },
    ],
    sibling_items: [],
    entries: [
      entry('receipt', 'receipt', 1),
      { ...entry('issue', 'issue', 2, 'cancelled'), source_kind: 'booking', source_id: 'booking' },
      entry('transfer', 'transfer', 3),
      ...(['gain', 'loss'] as const).map((id, i) => ({
        ...entry(id, 'adjustment', i + 5),
        physical_at: date(i + 5),
        recorded_counted_at: date(i + 5),
        reconciliation_sha256: originFingerprint,
      })),
    ],
    lines: [
      line(1, 'receipt', '10', '10', null, origin),
      line(2, 'issue', '2', null, origin, null),
      line(3, 'transfer', '2', null, origin, destination),
      line(4, 'gain', '2', '10', null, origin),
      line(5, 'loss', '1', null, origin, null),
    ],
    ledger: [
      movement(1, 'receipt', 1, origin, '10', '10', '100'),
      movement(2, 'issue', 2, origin, '-2', '8', '-20'),
      movement(3, 'transfer', 3, origin, '-2', '6', '-20'),
      movement(4, 'transfer', 3, destination, '2', '2', '20'),
      movement(5, 'issue', 4, origin, '2', '8', '20'),
      movement(6, 'gain', 5, origin, '2', '10', '20'),
      movement(7, 'loss', 6, origin, '-1', '9', '-10'),
    ],
    bins: [
      { item_id: item, warehouse_id: origin, qty: '9', valuation_rate: '10' },
      { item_id: item, warehouse_id: destination, qty: '2', valuation_rate: '10' },
    ],
    accruals: [
      {
        id: 'estimate',
        item_id: item,
        warehouse_id: origin,
        qty: '2',
        source: 'booking',
        source_id: 'booking',
        status: 'realized',
        est_unit_cost: '10',
        est_value: '20',
        realized_value: '20',
        realized_qty: '2',
        realized_entry_id: 'issue',
        created_at: date(1),
        realized_at: date(2),
      },
    ],
    counts: [count('gain', 5, '8', '10'), count('loss', 6, '10', '9')],
    links: [],
    skips: [],
    corrections: [],
  };
}

describe('deterministic stock replay v4', () => {
  it('carries an earlier issue, dependent transfer and exact reverse, and keeps realized out of estimates', () => {
    const basis = history();
    const replay = deriveStockCostReplay([scope], basis);
    const rows = Object.fromEntries(
      replay.changes.map((row) => [row.kind + ':' + row.key, row.after]),
    );
    expect(rows).toEqual({
      'ledger:1': ['200', '20'],
      'ledger:2': ['-40', '20'],
      'ledger:3': ['-40', '20'],
      'ledger:4': ['40', '20'],
      'ledger:5': ['40', '20'],
      'ledger:6': ['40', '20'],
      'ledger:7': ['-20', '20'],
      'line:line1': ['20'],
      'line:line4': ['20'],
      'bin:item:origin': ['20'],
      'bin:item:destination': ['20'],
      'accrual:estimate': ['20', '40', '20'],
    });
    expect(replay.dates).toEqual([1, 2, 3, 4, 5, 6].map(date));
    expect(
      deriveStockCostReplay([scope], { ...basis, ledger: [...basis.ledger].reverse() }),
    ).toEqual(replay);
  });

  const undone = () => {
    const basis = history();
    basis.accruals[0] = { ...basis.accruals[0], status: 'released', released_at: date(4) };
    return basis;
  };

  it('counts a released accrual as zero when its issue was cancelled in full', () => {
    const rows = deriveStockCostReplay([scope], undone()).changes;
    expect(rows).toEqual(deriveStockCostReplay([scope], history()).changes);
    // Issue and reversal cancel out as restated too, and the realized value stays as history.
    expect(rows.filter((r) => ['2', '5'].includes(r.key)).map((r) => r.after[0])).toEqual([
      '-40',
      '40',
    ]);
    expect(rows.find((r) => r.kind === 'accrual')?.after).toEqual(['20', '40', '20']);
  });

  it('keeps an undone issue at zero when the same booking is completed again', () => {
    const basis = history();
    const again = { ...basis.entries[1], id: 'again', status: 'submitted' };
    const replay = deriveStockCostReplay([scope], {
      ...basis,
      entries: [
        ...basis.entries,
        { ...again, created_at: date(8), posted_at: date(8), updated_at: date(8) },
      ],
      lines: [...basis.lines, { ...basis.lines[1], id: 'line6', entry_id: 'again' }],
      ledger: [
        ...basis.ledger,
        { ...basis.ledger[1], id: '8', entry_id: 'again', posted_at: date(8), qty_after: '7' },
      ],
      bins: basis.bins.map((b) => (b.warehouse_id === origin ? { ...b, qty: '7' } : b)),
      accruals: [{ ...basis.accruals[0], realized_entry_id: 'again', realized_at: date(8) }],
    });
    const value = (id: string) =>
      replay.changes.find((r) => r.kind === 'ledger' && r.key === id)?.after[0];
    expect(['2', '5', '8'].map(value)).toEqual(['-40', '40', '-40']);
  });

  const row = (id: string, patch: Partial<DraftBasis['ledger'][number]>) => (b: DraftBasis) => ({
    ...b,
    ledger: b.ledger.map((r) => (r.id === id ? { ...r, ...patch } : r)),
  });
  const accrual = (patch: Partial<DraftBasis['accruals'][number]>) => (b: DraftBasis) => ({
    ...b,
    accruals: b.accruals.map((a) => ({ ...a, ...patch })),
  });
  const issue = (patch: Partial<DraftBasis['entries'][number]>) => (b: DraftBasis) => ({
    ...b,
    entries: b.entries.map((e) => (e.id === 'issue' ? { ...e, ...patch } : e)),
  });
  it.each<[string, string, (b: DraftBasis) => DraftBasis]>([
    [
      'no reversal',
      'released_reversal_missing',
      (b) => ({ ...b, ledger: b.ledger.filter((r) => r.id !== '5') }),
    ],
    ['a partial reversal', 'released_reversal_partial', row('5', { qty_delta: '1' })],
    ['a reversal elsewhere', 'released_other_warehouse', row('5', { warehouse_id: destination })],
    [
      'an accrual of another warehouse',
      'released_other_warehouse',
      accrual({ warehouse_id: destination }),
    ],
    [
      'an issue of another item',
      'released_other_item',
      (b) => row('5', { item_id: 'sibling' })(row('2', { item_id: 'sibling' })(b)),
    ],
    ['another quantity', 'released_quantity_mismatch', accrual({ realized_qty: '1' })],
    ['a posted value left over', 'released_value_left', row('5', { value_delta: '19.99' })],
    ['an issue still posted', 'released_no_cancelled_issue', issue({ status: 'submitted' })],
    ['a cancelled receipt', 'released_no_cancelled_issue', issue({ type: 'receipt' })],
    ['an issue of another booking', 'released_no_cancelled_issue', issue({ source_id: 'other' })],
    ['an issue of another source', 'released_no_cancelled_issue', issue({ source_kind: 'pos' })],
    [
      'an unknown issue',
      'released_no_cancelled_issue',
      accrual({ realized_entry_id: 'not-captured' }),
    ],
    ['no issue id', 'realized_fields_incomplete', accrual({ realized_entry_id: null })],
    ['no realized quantity', 'realized_fields_incomplete', accrual({ realized_qty: null })],
    ['no realized value', 'realized_fields_incomplete', accrual({ realized_value: null })],
    ['no realized time', 'realized_fields_incomplete', accrual({ realized_at: null })],
    ['no release time', 'released_no_cancelled_issue', accrual({ released_at: null })],
  ])('refuses a released accrual with %s', (_case, reason, change) => {
    const run = () => deriveStockCostReplay([scope], change(undone()));
    expect(run).toThrow(expect.objectContaining({ code: 'unsupported_history', reason }));
  });

  it.each<[string, string, Partial<DraftBasis['accruals'][number]>]>([
    ['another quantity', 'realized_quantity_mismatch', { realized_qty: '1' }],
    ['another value', 'realized_value_mismatch', { realized_value: '19' }],
    ['no quantity', 'realized_fields_incomplete', { realized_qty: null }],
    ['no value', 'realized_fields_incomplete', { realized_value: null }],
    ['no time', 'realized_fields_incomplete', { realized_at: null }],
    ['no issue id', 'realized_fields_incomplete', { realized_entry_id: null }],
    ['a movement that does not exist', 'estimate_position_mismatch', { ledger_position: '99' }],
    ['a movement elsewhere', 'estimate_position_mismatch', { ledger_position: '4' }],
    ['a rate from before any movement', 'estimate_position_mismatch', { ledger_position: '0' }],
    ['a rate no movement had', 'estimate_rate_not_found', { est_unit_cost: '11', est_value: '22' }],
  ])('refuses a realized accrual with %s', (_case, reason, patch) => {
    const run = () => deriveStockCostReplay([scope], accrual(patch)(history()));
    expect(run).toThrow(expect.objectContaining({ code: 'unsupported_history', reason }));
  });

  it('takes the estimate from the saved movement, whatever the row time says', () => {
    const estimate = (patch: Partial<DraftBasis['accruals'][number]>) =>
      deriveStockCostReplay([scope], accrual(patch)(history())).changes.find(
        (c) => c.kind === 'accrual',
      )?.after;
    expect(estimate({ ledger_position: '1', created_at: date(30) })).toEqual(['20', '40', '20']);
    // Taken before the corrected receipt: at zero, so there is nothing to correct.
    const zero = { est_unit_cost: '0', est_value: '0' };
    expect(estimate({ ...zero, ledger_position: '0', created_at: date(30) })).toBeUndefined();
  });

  it('refuses a restated value left over, and realized fields on an open accrual', () => {
    const basis = undone();
    const rows = basis.ledger.filter((r) => r.entry_id === 'issue');
    const refusal = (restated: string[]) =>
      undoneIssueRefusal(basis.accruals[0], basis.entries[1], rows, (r) =>
        stockDecimal(restated[rows.indexOf(r)]),
      );
    expect(refusal(['-40', '40'])).toBeNull();
    expect(refusal(['-40', '39.9999'])).toBe('released_value_left');
    expect(() => deriveStockCostReplay([scope], accrual({ status: 'open' })(basis))).toThrow(
      'unsupported_history',
    );
  });

  it('refuses different ordinals, unsupported replacement, anonymous counts, and even tiny source quantity changes', () => {
    const basis = history();
    const wrong = (patch: Partial<DraftBasis>) =>
      expect(() => deriveStockCostReplay([scope], { ...basis, ...patch })).toThrow(
        'unsupported_history',
      );
    wrong({ lines: basis.lines.map((l) => (l.id === 'line3' ? { ...l, uom: 'box' } : l)) });
    wrong({ corrections: [{ source: 'receipt', replacement: 'other' }] });
    wrong({ counts: basis.counts.filter((c) => c.adjustment_entry_id !== 'gain') });
    wrong({
      counts: basis.counts.map((c) =>
        c.adjustment_entry_id === 'gain' ? { ...c, status: 'draft' } : c,
      ),
    });
    wrong({
      ledger: basis.ledger.map((r) => (r.id === '4' ? { ...r, qty_after: '2.000000001' } : r)),
    });
    wrong({
      ledger: basis.ledger.map((r) => (r.id === '2' ? { ...r, value_delta: '-19.99999999' } : r)),
    });
  });

  it('requires each mixed sibling leg instead of borrowing coverage from the scoped item', () => {
    const basis = history();
    const sibling = { ...basis.items[0], id: 'sibling' };
    const line = { ...basis.lines[2], id: 'sibling-transfer', item_id: sibling.id, line_no: 2 };
    const siblingLegs = [
      { ...basis.ledger[2], id: '30', item_id: sibling.id, qty_after: '3' },
      { ...basis.ledger[3], id: '31', item_id: sibling.id },
    ];
    const mixed = {
      ...basis,
      sibling_items: [sibling],
      lines: [...basis.lines, line],
      ledger: [...basis.ledger, ...siblingLegs],
    };
    expect(deriveStockCostReplay([scope], mixed)).toEqual(deriveStockCostReplay([scope], basis));
    for (const ledger of [
      mixed.ledger.filter((l) => l.id !== '31'),
      mixed.ledger.map((l) => (l.id === '31' ? { ...l, qty_delta: '0' } : l)),
      mixed.ledger.map((l) => (l.id === '31' ? { ...l, posted_at: date(4) } : l)),
    ]) {
      expect(() => deriveStockCostReplay([scope], { ...mixed, ledger })).toThrow(
        'unsupported_history',
      );
    }
  });

  it('excludes a proven old absorption, never an old-looking line without evidence', () => {
    const basis = history();
    const old = {
      ...basis.entries[0],
      id: 'old',
      type: 'issue',
      created_at: date(0),
      posted_at: date(0),
      updated_at: date(0),
      physical_at: date(0),
    };
    const line = {
      ...basis.lines[1],
      id: 'old-line',
      entry_id: old.id,
      from_warehouse_id: destination,
    };
    const skip = {
      id: '99',
      entry_id: old.id,
      entry_line_id: line.id,
      count_line_id: 'count-line',
      item_id: item,
      warehouse_id: destination,
      phase: 'submit' as const,
      qty_delta: '-2',
      physical_at: date(0),
      created_at: date(0),
      checkpoint_counted_at: date(0),
      checkpoint_locked_at: date(0),
    };
    const expanded = { ...basis, entries: [...basis.entries, old], lines: [...basis.lines, line] };
    expect(() => deriveStockCostReplay([scope], expanded)).toThrow('unsupported_history');
    expect(deriveStockCostReplay([scope], { ...expanded, skips: [skip] })).toEqual(
      deriveStockCostReplay([scope], basis),
    );
    for (const skips of [
      [{ ...skip, qty_delta: '-1' }],
      [skip, { ...skip, id: '100' }],
      [{ ...skip, created_at: date(1) }],
    ]) {
      expect(() => deriveStockCostReplay([scope], { ...expanded, skips })).toThrow(
        'unsupported_history',
      );
    }
    const cancelled = { ...old, status: 'cancelled', updated_at: date(0) };
    expect(
      deriveStockCostReplay([scope], {
        ...expanded,
        entries: [...basis.entries, cancelled],
        skips: [skip],
      }),
    ).toEqual(deriveStockCostReplay([scope], basis));
    for (const parent of [
      { ...cancelled, updated_at: date(2) },
      { ...old, status: 'draft' },
    ]) {
      expect(() =>
        deriveStockCostReplay([scope], {
          ...expanded,
          entries: [...basis.entries, parent],
          skips: [skip],
        }),
      ).toThrow('unsupported_history');
    }
  });

  it.each(['stock-cost-source-v1', 'stock-cost-source-v2', 'stock-cost-source-v3'])(
    'does not reinterpret a %s export as closed source',
    (version) => {
      const prior = { ...history(), version } as unknown as DraftBasis;
      expect(() => deriveStockCostReplay([scope], prior)).toThrow('unsupported_history');
    },
  );

  it('retains finite decimals exactly and refuses a finite division beyond its explicit domain', () => {
    expect(stockDecimal('201.23456789012345678').dividedBy(stockDecimal('10')).toString()).toBe(
      '20.123456789012345678',
    );
    expect(stockDecimal('2').dividedBy(stockDecimal('3')).toString()).toBe(
      '0.666666666666666666666666666666666667',
    );
    expect(() => stockDecimal('1').dividedBy(stockDecimal((2n ** 81n).toString()))).toThrow();
  });

  it('aggregates exact issue money before the four-place settlement boundary', () => {
    const leg = { itemId: item, warehouseId: origin, costManaged: true };
    const totals = totalOperationalIssue(
      [
        { ...leg, qtyDelta: '-1', valueDelta: '-9007199254740993.00004' },
        { ...leg, qtyDelta: '0', valueDelta: '-0.00001' },
      ],
      (row) => row.itemId,
    );
    expect(totals.get(item)).toEqual({ realizedQty: '1', realizedValue: '9007199254740993.0001' });
  });
});
