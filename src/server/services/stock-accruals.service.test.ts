import '$server/test-utils/stock-work-unit-boundary';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createMockDb } from '$server/test-utils/mock-db';
import {
  accrueConsumption,
  releaseAccruals,
  resolveDefaultWarehouse,
  realizeAccruals,
  restoreAfterSaleVoid,
  accrualSummaryForSources,
  availableToPromise,
} from './stock-accruals.service';

// Spec 133: the mark's own SQL is proven on PGlite (pos/sale-appointments.pg.test.ts).
const liveMarkMock = vi.fn(async (): Promise<Record<string, string> | null> => null);
vi.mock('./pos/sale-appointments', () => ({ liveSaleMarkInTx: () => liveMarkMock() }));

beforeEach(() => {
  vi.clearAllMocks();
});

const ctx = (db: unknown) => ({ db: db as never, tenantId: 'org-1' });

describe('resolveDefaultWarehouse', () => {
  it('prefers the flagged default over the earliest-created', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([
      [
        { id: 'w-old', isDefault: false },
        { id: 'w-def', isDefault: true },
      ],
    ]);
    expect(await resolveDefaultWarehouse(ctx(db))).toBe('w-def');
  });
  it('falls back to the earliest-created; null when no warehouses', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([[{ id: 'w-old', isDefault: false }], []]);
    expect(await resolveDefaultWarehouse(ctx(db))).toBe('w-old');
    expect(await resolveDefaultWarehouse(ctx(db))).toBeNull();
  });
});

describe('accrueConsumption', () => {
  it('accrues explicit lines with server-side uom conversion and bin-rate cost', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([
      [], // existing accruals for source (none)
      [{ id: 'w1', isDefault: true }], // warehouses (default resolution)
      [], // stk_item_components (Slice 1b) — none, so the explosion is the identity
      [{ id: 'i1', unitsPerStockUom: '500' }], // items (500 ml per caja)
      [{ itemId: 'i1', valuationRate: '100' }], // bins (S/100 per caja)
      [], // delete open rows
      [], // insert new rows
    ]);
    const n = await accrueConsumption(ctx(db), {
      source: 'booking',
      sourceId: 'b1',
      finProductId: 'p1',
      lines: [{ itemId: 'i1', qtyConsumption: 5 }], // 5 ml → 0.01 caja → est S/1
    });
    expect(n).toBe(1);
    expect(db.insert).toHaveBeenCalled();
  });

  it('computes defaults from stk_consumption when no lines are passed', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([
      [], // existing accruals
      [{ id: 'w1', isDefault: false }], // warehouses
      [{ itemId: 'i1', qtyPerUnit: '2' }], // mapping: 2 per unit
      [], // stk_item_components (Slice 1b) — none
      [{ id: 'i1', unitsPerStockUom: null }], // item (no conversion)
      [], // bins (no bin yet → cost 0)
      [], // delete
      [], // insert
    ]);
    const n = await accrueConsumption(ctx(db), {
      source: 'booking',
      sourceId: 'b1',
      finProductId: 'p1',
    });
    expect(n).toBe(1);
  });

  it('is a no-op when the source is already settled (realized rows exist)', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([[{ id: 'a1', status: 'realized' }]]);
    const n = await accrueConsumption(ctx(db), {
      source: 'booking',
      sourceId: 'b1',
      finProductId: 'p1',
      lines: [{ itemId: 'i1', qtyConsumption: 5 }],
    });
    expect(n).toBe(0);
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('is a no-op when the org has no warehouses', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([[], []]); // no accruals, no warehouses
    const n = await accrueConsumption(ctx(db), {
      source: 'booking',
      sourceId: 'b1',
      finProductId: 'p1',
      lines: [{ itemId: 'i1', qtyConsumption: 5 }],
    });
    expect(n).toBe(0);
  });

  it('is a no-op for an unmapped product (no lines, empty stk_consumption)', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([[], [{ id: 'w1', isDefault: true }], []]); // no accruals, warehouse, empty mapping
    const n = await accrueConsumption(ctx(db), {
      source: 'booking',
      sourceId: 'b1',
      finProductId: 'p1',
    });
    expect(n).toBe(0);
  });

  it('all-unknown item lines → no-op, does NOT wipe the existing open set', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([
      [], // existing accruals
      [{ id: 'w1', isDefault: true }], // warehouses
      [], // items lookup — none of the line items exist
      [], // bins
    ]);
    const n = await accrueConsumption(ctx(db), {
      source: 'booking',
      sourceId: 'b1',
      finProductId: 'p1',
      lines: [{ itemId: 'ghost', qtyConsumption: 5 }],
    });
    expect(n).toBe(0);
    expect(db.delete).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
  });
});

describe('releaseAccruals', () => {
  it('flips only open rows and reports the count', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([[{ id: 'a1' }, { id: 'a2' }]]); // update(...).returning()
    const n = await releaseAccruals(ctx(db), 'booking', 'b1');
    expect(n).toBe(2);
    expect(db.update).toHaveBeenCalled();
  });
});

const actor = { id: 'u1', name: 'Test User' };

describe('accrueConsumption — 0-qty mappings (spec 033)', () => {
  it('defaults path skips a 0 mapping and accrues the rest', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([
      [], // existing accruals
      [{ id: 'w1', isDefault: false }], // warehouses
      [
        { itemId: 'i1', qtyPerUnit: '30' },
        { itemId: 'i2', qtyPerUnit: '0' },
      ], // mapping
      [], // stk_item_components
      [{ id: 'i1', unitsPerStockUom: null }], // items (only i1 survives the filter)
      [], // bins
      [], // delete
      [], // insert
    ]);
    const n = await accrueConsumption(ctx(db), {
      source: 'booking',
      sourceId: 'b1',
      finProductId: 'p1',
    });
    expect(n).toBe(1);
  });

  it('a product mapped only at 0 accrues nothing', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([
      [], // existing accruals
      [{ id: 'w1', isDefault: false }], // warehouses
      [{ itemId: 'i2', qtyPerUnit: '0' }], // mapping
    ]);
    const n = await accrueConsumption(ctx(db), {
      source: 'booking',
      sourceId: 'b1',
      finProductId: 'p1',
    });
    expect(n).toBe(0);
    expect(db.insert).not.toHaveBeenCalled();
  });
});

describe('realizeAccruals', () => {
  it('lines: [] with no entry releases the open accruals and books nothing', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([
      [
        {
          id: 'a1',
          itemId: 'i1',
          qty: '1',
          qtyConsumption: '30',
          finProductId: 'p1',
          warehouseId: 'w1',
        },
      ], // open accruals
      [], // findEntryBySource
      [], // release update
    ]);
    const r = await realizeAccruals(ctx(db), {
      source: 'booking',
      sourceId: 'b1',
      lines: [],
      actor,
    });
    expect(r).toEqual({ entry: null, realized: 0, stockWarning: null });
    expect(db.update).toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('resumeOnly (bare status write) never issues or releases an unconfirmed open accrual', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([
      [
        {
          id: 'a1',
          itemId: 'i1',
          qty: '1',
          qtyConsumption: '1',
          finProductId: 'p1',
          warehouseId: 'w1',
        },
      ], // open accruals that appeared after the route's precheck
      [], // findEntryBySource: no draft to resume
      [], // sale mark: none
    ]);
    const r = await realizeAccruals(ctx(db), {
      source: 'booking',
      sourceId: 'b1',
      resumeOnly: true,
      actor,
    });
    expect(r).toEqual({ entry: null, realized: 0, stockWarning: null });
    expect(db.insert).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
  });

  it('no open accruals + no lines → clean no-op', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([
      [], // open accruals
      [], // findEntryBySource
    ]);
    const r = await realizeAccruals(ctx(db), { source: 'booking', sourceId: 'b1', actor });
    expect(r).toEqual({ entry: null, realized: 0, stockWarning: null });
  });

  it('a pre-existing SUBMITTED entry heals accruals without a second issue (idempotent retry)', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([
      [
        {
          id: 'a1',
          itemId: 'i1',
          qty: '0.01',
          qtyConsumption: '5',
          finProductId: 'p1',
          warehouseId: 'w1',
        },
      ], // open accruals
      [{ id: 'e1', orgId: 'org-1', status: 'submitted', type: 'issue' }], // findEntryBySource
      [], // no shortage flagged on the booking
      [{ itemId: 'i1', qtyDelta: '-0.01', valueDelta: '-1' }], // ledger rows for e1
      [], // update accrual a1 → realized
    ]);
    const r = await realizeAccruals(ctx(db), { source: 'booking', sourceId: 'b1', actor });
    expect(r.entry?.id).toBe('e1');
    expect(r.realized).toBe(1);
    expect(r.stockWarning).toBeNull();
  });

  it('a draft that fails to submit returns stockWarning, leaves accruals open (negative-stock completion path)', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([
      [
        {
          id: 'a1',
          itemId: 'i1',
          qty: '10',
          qtyConsumption: '10',
          finProductId: 'p1',
          warehouseId: 'w1',
        },
      ], // open accruals
      [{ id: 'e1', orgId: 'org-1', status: 'draft', type: 'issue' }], // findEntryBySource → draft
      [], // no shortage flagged on the booking
      // submitEntry's internal sequence:
      [{ id: 'e1', orgId: 'org-1', status: 'draft', type: 'issue', humanId: null }], // entry for update
      [
        {
          id: 'l1',
          entryId: 'e1',
          itemId: 'i1',
          qty: '10',
          uom: null,
          rate: null,
          fromWarehouseId: 'w1',
          toWarehouseId: null,
          lineNo: 0,
        },
      ], // lines
      [{ id: 'i1' }], // item existence
      [{ id: 'w1' }], // warehouse existence
      [{ qty: '2', valuationRate: '1' }], // bin: only 2 in stock → negative_stock
    ]);
    const r = await realizeAccruals(ctx(db), { source: 'booking', sourceId: 'b1', actor });
    expect(r.stockWarning).toMatchObject({ code: 'negative_stock', draftEntryId: 'e1' });
    expect(r.realized).toBe(0);
    expect(db.update).not.toHaveBeenCalled(); // accruals untouched — still open
  });

  it('a duplicate_source race in the create branch degrades to stockWarning, not a throw', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([
      [
        {
          id: 'a1',
          itemId: 'i1',
          qty: '0.01',
          qtyConsumption: '5',
          finProductId: 'p1',
          warehouseId: 'w1',
        },
      ], // open accruals
      [], // findEntryBySource → none (the race window)
      [], // no shortage flagged on the booking
      // createServiceIssue's internal sequence:
      [{ id: 'p1', name: 'Botox' }], // product lookup
      [{ id: 'e-race' }], // dup guard FINDS the racing entry → StockError('duplicate_source')
    ]);
    const r = await realizeAccruals(ctx(db), { source: 'booking', sourceId: 'b1', actor });
    expect(r.stockWarning).toMatchObject({ code: 'duplicate_source' });
    expect(r.realized).toBe(0);
    expect(db.update).not.toHaveBeenCalled();
  });
});

describe('realizeAccruals — supplies already out with the sale (spec 133)', () => {
  const mark = { ticketId: 'tk-1', humanId: 'POS-2026-00161', lineId: 'ln-1', at: '' };
  const openRow = {
    id: 'a1',
    itemId: 'i1',
    qty: '1',
    qtyConsumption: '30',
    finProductId: 'p1',
    warehouseId: 'w1',
  };

  it('a marked appointment issues nothing even with dialog lines; open rows are released', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([
      [openRow], // open accruals
      [], // findEntryBySource
      [], // release update
    ]);
    liveMarkMock.mockResolvedValueOnce(mark);
    const r = await realizeAccruals(ctx(db), {
      source: 'booking',
      sourceId: 'b1',
      lines: [{ itemId: 'i1', qty: 1, qtyConsumption: 30 }],
      finProductId: 'p1',
      actor,
    });
    expect(r).toEqual({ entry: null, realized: 0, stockWarning: null, issuedAtSale: mark });
    expect(db.insert).not.toHaveBeenCalled();
    expect(db.update).toHaveBeenCalledTimes(1);
  });

  it('no mark (sale voided, or line unlinked) → realizes as before', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([[], []]);
    const r = await realizeAccruals(ctx(db), { source: 'booking', sourceId: 'b1', actor });
    expect(r).toEqual({ entry: null, realized: 0, stockWarning: null });
    expect(liveMarkMock).toHaveBeenCalledTimes(1);
  });

  it('an appointment that already has its own submitted movement is not second-guessed', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([
      [openRow],
      [{ id: 'e1', orgId: 'org-1', status: 'submitted', type: 'issue' }],
      [], // no shortage flagged on the booking
      [{ itemId: 'i1', qtyDelta: '-1', valueDelta: '-1' }],
      [],
    ]);
    const r = await realizeAccruals(ctx(db), { source: 'booking', sourceId: 'b1', actor });
    expect(r.realized).toBe(1);
    expect(liveMarkMock).not.toHaveBeenCalled();
  });

  it('other sources never look for a mark', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([[], []]);
    await realizeAccruals(ctx(db), { source: 'ticket', sourceId: 't1', actor });
    expect(liveMarkMock).not.toHaveBeenCalled();
  });
});

describe('restoreAfterSaleVoid (spec 133 R8)', () => {
  const b = (o: Record<string, unknown> = {}) => ({
    id: 'b1',
    status: 'accepted',
    productId: 'p1',
    twice: false,
    ...o,
  });

  it('a live appointment gets its released reservation back, nothing issued', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([[{ id: 'a1' }]]); // reopen … returning
    await restoreAfterSaleVoid(ctx(db), [b()], actor);
    expect(db.update).toHaveBeenCalledTimes(1);
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('a completed appointment issues once now (its own movement was never made)', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([
      [{ id: 'a1' }], // reopen … returning
      [{ status: 'completed', productId: 'p1' }], // booking re-read under the gates
      [
        {
          id: 'a1',
          itemId: 'i1',
          qty: '1',
          qtyConsumption: '1',
          finProductId: 'p1',
          warehouseId: 'w1',
        },
      ],
      [{ id: 'e1', orgId: 'org-1', status: 'submitted', type: 'issue' }], // its entry
      [{ itemId: 'i1', qtyDelta: '-1', valueDelta: '-1' }],
      [], // accrual → realized
    ]);
    await restoreAfterSaleVoid(ctx(db), [b({ status: 'completed' })], actor);
    expect(db.update).toHaveBeenCalledTimes(2); // reopen, then realize
  });

  it('a completed appointment whose service changed since the void read issues nothing', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([
      [{ id: 'a1' }], // reopen … returning
      [{ status: 'completed', productId: 'p2' }], // corrected under the gates
    ]);
    await restoreAfterSaleVoid(ctx(db), [b({ status: 'completed' })], actor);
    expect(db.update).toHaveBeenCalledTimes(1); // reopen only
  });

  it('issuedTwice, cancelled and service-less appointments are left alone', async () => {
    const { db } = createMockDb();
    await restoreAfterSaleVoid(
      ctx(db),
      [b({ twice: true }), b({ status: 'cancelled' }), b({ productId: null })],
      actor,
    );
    expect(db.update).not.toHaveBeenCalled();
    expect(db.select).not.toHaveBeenCalled();
  });
});

describe('accrualSummaryForSources', () => {
  it('folds per-source status counts and values', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([
      [
        {
          sourceId: 'b1',
          status: 'open',
          estValue: '10',
          realizedValue: null,
          realizedEntryId: null,
        },
        {
          sourceId: 'b1',
          status: 'open',
          estValue: '5',
          realizedValue: null,
          realizedEntryId: null,
        },
        {
          sourceId: 'b2',
          status: 'realized',
          estValue: '7',
          realizedValue: '8',
          realizedEntryId: 'e1',
        },
      ],
    ]);
    const out = await accrualSummaryForSources(ctx(db), 'booking', ['b1', 'b2']);
    const b1 = out.find((s) => s.sourceId === 'b1')!;
    const b2 = out.find((s) => s.sourceId === 'b2')!;
    expect(b1).toMatchObject({ open: 2, realized: 0, estValue: 15 });
    expect(b2).toMatchObject({ open: 0, realized: 1, realizedValue: 8, realizedEntryId: 'e1' });
  });
  it('returns [] for an empty id list without querying', async () => {
    const { db } = createMockDb();
    expect(await accrualSummaryForSources(ctx(db), 'booking', [])).toEqual([]);
    expect(db.select).not.toHaveBeenCalled();
  });
});

describe('availableToPromise', () => {
  it('bin qty minus open committed qty', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([
      [{ qty: '10' }], // bin
      [{ total: '3' }], // open accruals sum
    ]);
    expect(await availableToPromise(ctx(db), 'i1', 'w1')).toBe(7);
  });
});
