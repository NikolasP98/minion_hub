import { describe, it, expect, beforeEach, vi } from 'vitest';
import { and, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { createMockDb } from '$server/test-utils/mock-db';
import {
  submitEntry,
  cancelEntry,
  rebuildBins,
  StockError,
  buildInvoiceIssuePreview,
  createIssueFromInvoice,
  buildServiceIssuePreview,
  createServiceIssue,
  findEntryBySource,
  setConsumption,
  createItem,
  updateItem,
  updateWarehouse,
  listWarehouses,
  itemOnHandInfo,
  listItems,
  archiveItems,
  lockStockWrite,
  submitEntryInTx,
  cancelEntryInTx,
  createEntryInTx,
} from './stock.service';

// `and` is spied (not stubbed — it still delegates to the real implementation)
// so listWarehouses's condition COUNT (org filter alone vs. org + archived
// filter) is observable without reaching into drizzle's internal SQL shape.
vi.mock('drizzle-orm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('drizzle-orm')>();
  return { ...actual, and: vi.fn(actual.and) };
});

beforeEach(() => {
  vi.clearAllMocks();
});

// pg rows are typed for PostgresJsDatabase; the mock db is structural — cast.
const ctx = (db: unknown) => ({ db: db as never, tenantId: 'org-1' });
const actor = { id: 'u1', name: 'Test User' };

describe('submitEntry — guards', () => {
  it('blocks a double-submit: an already-submitted entry is rejected before touching lines/bins', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([
      [{ id: 'e1', orgId: 'org-1', status: 'submitted', type: 'issue', humanId: 'STE-2026-00001' }],
    ]);
    await expect(submitEntry(ctx(db), 'e1', actor)).rejects.toMatchObject({ code: 'not_draft' });
  });

  it('rejects a submit for a missing entry', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([[]]);
    await expect(submitEntry(ctx(db), 'missing', actor)).rejects.toMatchObject({
      code: 'not_found',
    });
  });

  it('enforces the negative-stock guard end-to-end: an issue larger than the bin is rejected before any ledger/bin write', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([
      [{ id: 'e1', orgId: 'org-1', status: 'draft', type: 'issue', humanId: null }], // entry (for update)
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
      [{ id: 'i1', code: 'SKU-1', name: 'Widget' }], // item existence
      [{ id: 'w1' }], // warehouse existence
      [{ qty: '2', valuationRate: '1' }], // locked bin: only 2 in stock, issuing 10
    ]);
    await expect(submitEntry(ctx(db), 'e1', actor)).rejects.toMatchObject({
      code: 'negative_stock',
      // The error must name the item and available qty, not a raw UUID —
      // a trainer reading this on-screen needs to know what to restock.
      message: expect.stringMatching(/SKU-1 \(Widget\).*2 available/),
    });
    // Guard fires before the ledger insert / bins upsert.
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('rejects an entry with no lines', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([
      [{ id: 'e1', orgId: 'org-1', status: 'draft', type: 'issue', humanId: null }],
      [], // no lines
    ]);
    await expect(submitEntry(ctx(db), 'e1', actor)).rejects.toMatchObject({ code: 'no_lines' });
  });

  it('rejects a submit against an archived warehouse before touching bins', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([
      [{ id: 'e1', orgId: 'org-1', status: 'draft', type: 'issue', humanId: null }], // entry (for update)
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
      [{ id: 'w1', archivedAt: new Date('2026-01-01') }], // warehouse existence — archived
    ]);
    await expect(submitEntry(ctx(db), 'e1', actor)).rejects.toMatchObject({
      code: 'warehouse_archived',
    });
    // Guard fires before the bin lock / ledger insert.
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('lets a submit against an active warehouse continue past the archived-warehouse guard', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([
      [{ id: 'e1', orgId: 'org-1', status: 'draft', type: 'issue', humanId: null }], // entry (for update)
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
      [{ id: 'w1', archivedAt: null }], // warehouse existence — active
      [{ qty: '2', valuationRate: '1' }], // locked bin: only 2 in stock, issuing 10
    ]);
    // Reaches the (unrelated) negative-stock guard, proving the archived check
    // let an active warehouse through instead of blocking it.
    await expect(submitEntry(ctx(db), 'e1', actor)).rejects.toMatchObject({
      code: 'negative_stock',
    });
  });
});

describe('cancelEntry — guards', () => {
  it('rejects cancelling a draft (only submitted entries can be cancelled)', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([[{ id: 'e1', orgId: 'org-1', status: 'draft', type: 'receipt' }]]);
    await expect(cancelEntry(ctx(db), 'e1', actor)).rejects.toMatchObject({
      code: 'not_submitted',
    });
  });

  it('rejects cancelling an already-cancelled entry (idempotent — cannot double-cancel)', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([[{ id: 'e1', orgId: 'org-1', status: 'cancelled', type: 'receipt' }]]);
    await expect(cancelEntry(ctx(db), 'e1', actor)).rejects.toMatchObject({
      code: 'not_submitted',
    });
  });

  it('rejects a missing entry', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([[]]);
    await expect(cancelEntry(ctx(db), 'missing', actor)).rejects.toMatchObject({
      code: 'not_found',
    });
  });
});

describe('rebuildBins — recovery path', () => {
  it('replays the ledger and rewrites bins from it (delete-then-reinsert, scoped to the org)', async () => {
    const { db } = createMockDb();
    const dialect = new PgDialect();
    const queries: string[] = [];
    const rawDb = db as unknown as { execute(query: SQL): Promise<unknown> };
    vi.mocked(rawDb.execute).mockImplementation((query) => {
      const { sql } = dialect.sqlToQuery(query);
      queries.push(sql);
      return Promise.resolve(sql.includes('returning item_id') ? [{ item_id: 'i1' }] : []);
    });
    const result = await rebuildBins(ctx(db));
    expect(result).toEqual({ itemsAffected: 1, binsWritten: 1 });
    expect(queries.at(-2)).toMatch(/delete from stk_bins where org_id=\$1/);
    expect(queries.at(-1)).toMatch(/from stk_cost_ledger_v1 where org_id=\$1/);
  });

  it('an org with no ledger history rebuilds to zero bins', async () => {
    const { db, resolve } = createMockDb();
    resolve([]);
    const result = await rebuildBins(ctx(db));
    expect(result).toEqual({ itemsAffected: 0, binsWritten: 0 });
  });
});

describe('StockError', () => {
  it('carries a machine-readable code alongside the message', () => {
    const e = new StockError('boom', 'negative_stock');
    expect(e.code).toBe('negative_stock');
    expect(e.name).toBe('StockError');
    expect(e).toBeInstanceOf(Error);
  });
});

describe('buildInvoiceIssuePreview — aggregation, unmatched', () => {
  it('sums mapped lines through the recipe and reports everything without one as unmatched', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([
      [{ id: 'inv1' }], // invoice
      [
        { productId: 'p1', description: 'Botox', quantity: '2' }, // mapped (p1 -> item_tox, x30)
        { productId: 'p2', description: 'Dermaquench', quantity: '1' }, // its 1-unit recipe row
        { productId: 'p3', description: 'Unknown service', quantity: '1' }, // no recipe
        { productId: null, description: 'Misc line', quantity: '3' }, // no product link at all
      ], // invoice items
      [
        { finProductId: 'p1', itemId: 'item_tox', qtyPerUnit: '30' },
        { finProductId: 'p2', itemId: 'item_derma', qtyPerUnit: '1' },
      ], // stk_consumption mapping rows
      [], // no recipe components
      [
        { id: 'item_tox', name: 'Toxina Botulinica', code: 'TOX', uom: 'unit' },
        { id: 'item_derma', name: 'Dermaquench', code: 'DQ', uom: 'unit' },
      ], // item detail lookup
      [{ itemId: 'item_tox', qty: '50', valuationRate: '25.5' }], // bins (item_derma has no bin row -> available 0)
    ]);

    const preview = await buildInvoiceIssuePreview(ctx(db), 'inv1', 'wh1');

    // No consumptionUom set on either item — qtyConsumption == qty (identity
    // conversion), matching pre-P5.1b behavior.
    expect(preview.lines).toEqual([
      {
        itemId: 'item_tox',
        itemName: 'Toxina Botulinica',
        itemCode: 'TOX',
        uom: 'unit',
        qty: 60,
        available: 50,
        qtyConsumption: 60,
        consumptionUom: null,
        unitsPerStockUom: null,
        subunitsPerStockUom: null,
        diagramEnabled: false,
        estUnitCost: 25.5,
        estValue: 1530,
      },
      {
        itemId: 'item_derma',
        itemName: 'Dermaquench',
        itemCode: 'DQ',
        uom: 'unit',
        qty: 1,
        available: 0,
        qtyConsumption: 1,
        consumptionUom: null,
        unitsPerStockUom: null,
        subunitsPerStockUom: null,
        diagramEnabled: false,
        estUnitCost: 0,
        estValue: 0,
      },
    ]);
    expect(preview.unmatched).toEqual([
      { description: 'Unknown service', quantity: 1 },
      { description: 'Misc line', quantity: 3 },
    ]);
  });

  it('converts consumption-uom qty to stock-uom qty: 5ml against a 500ml/caja item → 0.01 caja', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([
      [{ id: 'inv1' }], // invoice
      [{ productId: 'p1', description: 'Botox 5ml shot', quantity: '5' }], // invoice items — 5 units of consumption-uom-per-service
      [{ finProductId: 'p1', itemId: 'item_caja', qtyPerUnit: '1' }], // mapping: 1 ml per unit sold
      [], // no recipe components
      [
        {
          id: 'item_caja',
          name: 'Botox 500ml caja',
          code: 'CJX',
          uom: 'caja',
          consumptionUom: 'ml',
          unitsPerStockUom: '500',
          subunitsPerStockUom: null,
          diagramEnabled: true,
        },
      ], // item detail lookup
      [{ itemId: 'item_caja', qty: '2', valuationRate: '120' }], // bins — 2 cajas available
    ]);

    const preview = await buildInvoiceIssuePreview(ctx(db), 'inv1', 'wh1');

    expect(preview.lines).toEqual([
      {
        itemId: 'item_caja',
        itemName: 'Botox 500ml caja',
        itemCode: 'CJX',
        uom: 'caja',
        qty: 0.01,
        available: 2,
        qtyConsumption: 5,
        consumptionUom: 'ml',
        unitsPerStockUom: 500,
        subunitsPerStockUom: null,
        diagramEnabled: true,
        estUnitCost: 120,
        estValue: 1.2,
      },
    ]);
  });

  it('expands an invoice-mapped recipe to the stock leaves used by commit paths', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([
      [{ id: 'inv1' }],
      [{ productId: 'p1', description: 'Composite treatment', quantity: '3' }],
      [{ finProductId: 'p1', itemId: 'recipe', qtyPerUnit: '2' }],
      [{ parentItemId: 'recipe', childItemId: 'serum', qty: '5' }],
      [
        { id: 'recipe', isStockItem: false },
        { id: 'serum', isStockItem: true },
      ],
      [
        {
          id: 'serum',
          name: 'Serum vial',
          code: 'SER-1',
          uom: 'vial',
          consumptionUom: 'ml',
          unitsPerStockUom: '100',
          subunitsPerStockUom: null,
          diagramEnabled: false,
        },
      ],
      [{ itemId: 'serum', qty: '2', valuationRate: '10' }],
    ]);

    const preview = await buildInvoiceIssuePreview(ctx(db), 'inv1', 'wh1');

    expect(preview.lines).toEqual([
      {
        itemId: 'serum',
        itemName: 'Serum vial',
        itemCode: 'SER-1',
        uom: 'vial',
        qty: 0.3,
        available: 2,
        qtyConsumption: 30,
        consumptionUom: 'ml',
        unitsPerStockUom: 100,
        subunitsPerStockUom: null,
        diagramEnabled: false,
        estUnitCost: 10,
        estValue: 3,
      },
    ]);
    expect(preview.unmatched).toEqual([]);
  });

  it('rejects a preview for an invoice not in this org', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([[]]); // invoice lookup empty
    await expect(buildInvoiceIssuePreview(ctx(db), 'missing', 'wh1')).rejects.toMatchObject({
      code: 'invoice_not_found',
    });
  });
});

describe('createIssueFromInvoice — duplicate guard + happy path', () => {
  it('refuses a second issue for an invoice that already has a non-cancelled entry', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([
      [{ id: 'inv1', providerRef: 'REF-1' }], // invoice
      [{ id: 'existing-entry' }], // duplicate check hits
    ]);
    await expect(
      createIssueFromInvoice(ctx(db), {
        invoiceId: 'inv1',
        warehouseId: '40000000-0000-4000-8000-000000000001',
        lines: [{ itemId: '30000000-0000-4000-8000-000000000001', qty: 5 }],
        actor,
      }),
    ).rejects.toMatchObject({ code: 'duplicate_invoice' });
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('rejects with no_lines before touching the db when lines is empty', async () => {
    const { db } = createMockDb();
    await expect(
      createIssueFromInvoice(ctx(db), {
        invoiceId: 'inv1',
        warehouseId: '40000000-0000-4000-8000-000000000001',
        lines: [],
        actor,
      }),
    ).rejects.toMatchObject({
      code: 'no_lines',
    });
  });

  it('creates a draft issue entry stamped with the invoice metadata when no duplicate exists', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([
      [{ id: 'inv1', providerRef: 'REF-1' }], // invoice
      [], // no duplicate
      [{ id: 'entry1', orgId: 'org-1', type: 'issue', status: 'draft' }], // stk_entries insert
      [], // stk_entry_lines insert
    ]);
    const entry = await createIssueFromInvoice(ctx(db), {
      invoiceId: 'inv1',
      warehouseId: '40000000-0000-4000-8000-000000000001',
      lines: [{ itemId: '30000000-0000-4000-8000-000000000001', qty: 5 }],
      actor,
    });
    expect(entry).toMatchObject({ id: 'entry1', status: 'draft', type: 'issue' });
  });
});

describe('buildServiceIssuePreview — invoice-free consumption from a service', () => {
  it('multiplies the mapping by the quantity performed and converts to stock uom: 2× a 5ml/unit service against a 500ml caja → 10ml = 0.02 caja', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([
      [{ id: 'p1', name: 'Menton (Opera II)', code: 'M04' }], // product lookup
      [{ itemId: 'item_caja', qtyPerUnit: '5' }], // mapping: 5 ml per unit performed
      [], // no recipe components: mapped item is already a stock leaf
      [
        {
          id: 'item_caja',
          name: 'HA Opera IV (Caja)',
          code: '1255',
          uom: 'caja',
          consumptionUom: 'ml',
          unitsPerStockUom: '500',
          subunitsPerStockUom: '10',
          diagramEnabled: true,
        },
      ], // item detail
      [{ itemId: 'item_caja', qty: '3', valuationRate: '80' }], // bins
    ]);

    const preview = await buildServiceIssuePreview(ctx(db), {
      finProductId: 'p1',
      quantity: 2,
      warehouseId: 'wh1',
    });

    expect(preview.hasMapping).toBe(true);
    expect(preview.productName).toBe('Menton (Opera II)');
    expect(preview.lines).toEqual([
      {
        itemId: 'item_caja',
        itemName: 'HA Opera IV (Caja)',
        itemCode: '1255',
        uom: 'caja',
        qty: 0.02,
        available: 3,
        qtyConsumption: 10,
        consumptionUom: 'ml',
        unitsPerStockUom: 500,
        subunitsPerStockUom: 10,
        diagramEnabled: true,
        estUnitCost: 80,
        estValue: 1.6,
      },
    ]);
  });

  it('a 0-qty mapping is kept in hasMapping but emits no preview line (spec 033)', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([
      [{ id: 'p1', name: 'Control Botox', code: 'CB' }], // product lookup
      [{ itemId: 'item_caja', qtyPerUnit: '0' }], // mapping at 0
      [], // no recipe components
    ]);
    const preview = await buildServiceIssuePreview(ctx(db), {
      finProductId: 'p1',
      quantity: 1,
      warehouseId: 'wh1',
    });
    expect(preview.hasMapping).toBe(true);
    expect(preview.lines).toEqual([]);
  });

  it('expands a mapped recipe to the same stock leaves and quantities as accrual commit', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([
      [{ id: 'p1', name: 'Composite treatment', code: 'C10' }], // product
      [{ itemId: 'recipe', qtyPerUnit: '2' }], // 3 services × 2 units = 6 at root
      [{ parentItemId: 'recipe', childItemId: 'serum', qty: '5' }], // 6 × 5 = 30
      [
        { id: 'recipe', isStockItem: false },
        { id: 'serum', isStockItem: true },
      ], // the commit path only accrues stock leaves
      [
        {
          id: 'serum',
          name: 'Serum vial',
          code: 'SER-1',
          uom: 'vial',
          consumptionUom: 'ml',
          unitsPerStockUom: '100',
          subunitsPerStockUom: null,
          diagramEnabled: false,
        },
      ],
      [{ itemId: 'serum', qty: '2', valuationRate: '10' }],
    ]);

    const preview = await buildServiceIssuePreview(ctx(db), {
      finProductId: 'p1',
      quantity: 3,
      warehouseId: 'wh1',
    });

    expect(preview.hasMapping).toBe(true);
    expect(preview.lines).toEqual([
      {
        itemId: 'serum',
        itemName: 'Serum vial',
        itemCode: 'SER-1',
        uom: 'vial',
        qty: 0.3,
        available: 2,
        qtyConsumption: 30,
        consumptionUom: 'ml',
        unitsPerStockUom: 100,
        subunitsPerStockUom: null,
        diagramEnabled: false,
        estUnitCost: 10,
        estValue: 3,
      },
    ]);
  });

  it('reports hasMapping:false with no lines for a service that consumes nothing', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([
      [{ id: 'p1', name: 'Consulta', code: 'C01' }], // product
      [], // no mappings
    ]);
    const preview = await buildServiceIssuePreview(ctx(db), {
      finProductId: 'p1',
      quantity: 1,
      warehouseId: 'wh1',
    });
    expect(preview.hasMapping).toBe(false);
    expect(preview.lines).toEqual([]);
  });

  it('rejects a preview for a product not in this org', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([[]]); // product lookup empty
    await expect(
      buildServiceIssuePreview(ctx(db), {
        finProductId: 'missing',
        quantity: 1,
        warehouseId: 'wh1',
      }),
    ).rejects.toMatchObject({
      code: 'product_not_found',
    });
  });
});

describe('createServiceIssue — customer + procedure note, no invoice', () => {
  it('rejects with no_lines before touching the db when lines is empty', async () => {
    const { db } = createMockDb();
    await expect(
      createServiceIssue(ctx(db), {
        finProductId: 'p1',
        quantity: 1,
        warehouseId: 'wh1',
        lines: [],
        actor,
      }),
    ).rejects.toMatchObject({ code: 'no_lines' });
  });

  it('creates a draft issue stamped with the party, note, and service metadata', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([
      [{ id: 'p1', name: 'Menton (Opera II)' }], // product lookup
      [{ id: 'entry1', orgId: 'org-1', type: 'issue', status: 'draft' }], // stk_entries insert
      [], // stk_entry_lines insert
    ]);
    const entry = await createServiceIssue(ctx(db), {
      finProductId: 'p1',
      quantity: 1,
      warehouseId: 'wh1',
      partyId: 'party-9',
      note: 'Dragged to 9ml on the left cheek',
      lines: [{ itemId: 'item_caja', qty: 0.018 }],
      actor,
    });
    expect(entry).toMatchObject({ id: 'entry1', status: 'draft', type: 'issue' });
  });
});

describe('createServiceIssue — source generalization', () => {
  it('stamps metadata source/sourceId and blocks a duplicate for the same source', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([
      [{ id: 'p1', name: 'Botox' }], // product
      [{ id: 'e-existing' }], // dup check finds an existing non-cancelled entry
    ]);
    await expect(
      createServiceIssue(ctx(db), {
        finProductId: 'p1',
        quantity: 1,
        warehouseId: 'w1',
        lines: [{ itemId: 'i1', qty: 1 }],
        actor,
        source: 'booking',
        sourceId: 'b1',
      }),
    ).rejects.toMatchObject({ code: 'duplicate_source' });
  });

  it('legacy service issues (no sourceId) skip the dup guard entirely', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([
      [{ id: 'p1', name: 'Botox' }], // product
      [
        {
          id: 'e1',
          orgId: 'org-1',
          type: 'issue',
          status: 'draft',
          metadata: { source: 'service' },
        },
      ], // insert entries returning
      [], // insert lines
    ]);
    const entry = await createServiceIssue(ctx(db), {
      finProductId: 'p1',
      quantity: 1,
      warehouseId: 'w1',
      lines: [{ itemId: 'i1', qty: 1 }],
      actor,
    });
    expect(entry.id).toBe('e1');
  });
});

describe('findEntryBySource', () => {
  it('returns the latest non-cancelled entry for the source', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([[{ id: 'e9', orgId: 'org-1', status: 'submitted', type: 'issue' }]]);
    const e = await findEntryBySource(ctx(db), 'booking', 'b1');
    expect(e?.id).toBe('e9');
  });
  it('returns null when none exists', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([[]]);
    expect(await findEntryBySource(ctx(db), 'booking', 'b1')).toBeNull();
  });
});

describe('setConsumption — validation', () => {
  it('rejects a negative or non-finite qtyPerUnit before touching the db (0 is allowed)', async () => {
    const { db } = createMockDb();
    await expect(
      setConsumption(ctx(db), { finProductId: 'p1', itemId: 'i1', qtyPerUnit: Infinity }, actor),
    ).rejects.toMatchObject({ code: 'invalid_qty' });
    await expect(
      setConsumption(ctx(db), { finProductId: 'p1', itemId: 'i1', qtyPerUnit: -1 }, actor),
    ).rejects.toMatchObject({
      code: 'invalid_qty',
    });
    expect(db.select).not.toHaveBeenCalled();
  });

  it('rejects when the item does not exist in this org', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([[]]); // item lookup empty
    await expect(
      setConsumption(ctx(db), { finProductId: 'p1', itemId: 'missing', qtyPerUnit: 1 }, actor),
    ).rejects.toMatchObject({
      code: 'item_not_found',
    });
  });

  it('rejects when the item exists but is not a stock item', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([[{ id: 'i1', isStockItem: false }]]);
    await expect(
      setConsumption(ctx(db), { finProductId: 'p1', itemId: 'i1', qtyPerUnit: 1 }, actor),
    ).rejects.toMatchObject({
      code: 'not_stock_item',
    });
  });

  it('rejects when the fin_product does not exist in this org', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([[{ id: 'i1', isStockItem: true }], []]); // item ok, product lookup empty
    await expect(
      setConsumption(ctx(db), { finProductId: 'missing', itemId: 'i1', qtyPerUnit: 1 }, actor),
    ).rejects.toMatchObject({
      code: 'product_not_found',
    });
  });

  it('upserts a valid mapping', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([
      [{ id: 'i1', isStockItem: true }],
      [{ id: 'p1' }],
      [], // no existing mapping (create)
      [{ id: 'c1', orgId: 'org-1', finProductId: 'p1', itemId: 'i1', qtyPerUnit: '2', note: null }],
    ]);
    const row = await setConsumption(
      ctx(db),
      { finProductId: 'p1', itemId: 'i1', qtyPerUnit: 2 },
      actor,
    );
    expect(row).toMatchObject({ id: 'c1', finProductId: 'p1', itemId: 'i1' });
  });
});

describe('setConsumption — audit trail (§7 audit tracing)', () => {
  beforeEach(() => {
    vi.doUnmock('./activity.service');
  });

  it('records old→new qty_per_unit into doc_audit_log via recordAudit, with the actor', async () => {
    vi.doMock('./activity.service', async () => {
      const actual =
        await vi.importActual<typeof import('./activity.service')>('./activity.service');
      return { ...actual, recordAudit: vi.fn(actual.recordAudit) };
    });
    // stock.service is already statically imported above (with the real,
    // unmocked activity.service bound in) — force a fresh module graph so this
    // dynamic re-import actually picks up the doMock'd recordAudit.
    vi.resetModules();
    const { setConsumption: setConsumptionSpied } = await import('./stock.service');
    const activity = await import('./activity.service');
    const { db, resolveSequence } = createMockDb();
    resolveSequence([
      [{ id: 'i1', isStockItem: true }], // item
      [{ id: 'p1' }], // product
      [{ qtyPerUnit: '1' }], // existing mapping: old qty = 1
      [{ id: 'c1', orgId: 'org-1', finProductId: 'p1', itemId: 'i1', qtyPerUnit: '2', note: null }], // upsert result
    ]);

    await setConsumptionSpied(ctx(db), { finProductId: 'p1', itemId: 'i1', qtyPerUnit: 2 }, actor);

    expect(activity.recordAudit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        refType: 'stk_consumption',
        refId: 'c1',
        op: 'update',
        changes: [{ field: 'qtyPerUnit', label: 'Qty per unit', old: 1, new: 2 }],
        actor,
      }),
    );
    vi.doUnmock('./activity.service');
  });

  it('emits no audit row when qtyPerUnit is unchanged (e.g. only note patched)', async () => {
    vi.doMock('./activity.service', async () => {
      const actual =
        await vi.importActual<typeof import('./activity.service')>('./activity.service');
      return { ...actual, recordAudit: vi.fn(actual.recordAudit) };
    });
    // stock.service is already statically imported above (with the real,
    // unmocked activity.service bound in) — force a fresh module graph so this
    // dynamic re-import actually picks up the doMock'd recordAudit.
    vi.resetModules();
    const { setConsumption: setConsumptionSpied } = await import('./stock.service');
    const activity = await import('./activity.service');
    const { db, resolveSequence } = createMockDb();
    resolveSequence([
      [{ id: 'i1', isStockItem: true }],
      [{ id: 'p1' }],
      [{ qtyPerUnit: '2' }], // existing mapping: same qty
      [
        {
          id: 'c1',
          orgId: 'org-1',
          finProductId: 'p1',
          itemId: 'i1',
          qtyPerUnit: '2',
          note: 'updated note',
        },
      ],
    ]);

    await setConsumptionSpied(
      ctx(db),
      { finProductId: 'p1', itemId: 'i1', qtyPerUnit: 2, note: 'updated note' },
      actor,
    );

    // recordAudit was called but no-ops on an empty changes array (own db.insert never runs).
    expect(activity.recordAudit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ changes: [] }),
    );
    vi.doUnmock('./activity.service');
  });
});

describe('createItem — uom cross-field validation', () => {
  it('rejects a consumptionUom without a unitsPerStockUom before touching the db', async () => {
    const { db } = createMockDb();
    await expect(
      createItem(ctx(db), {
        code: 'C1',
        name: 'Item',
        consumptionUom: 'ml',
        unitsPerStockUom: null,
      }),
    ).rejects.toMatchObject({ code: 'invalid_uom_config' });
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('allows a consumptionUom paired with a unitsPerStockUom', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([[{ id: 'i1', consumptionUom: 'ml', unitsPerStockUom: '500' }]]);
    const row = await createItem(ctx(db), {
      code: 'C1',
      name: 'Item',
      consumptionUom: 'ml',
      unitsPerStockUom: '500',
    });
    expect(row).toMatchObject({ id: 'i1' });
  });
});

describe('updateItem — uom cross-field validation (merged against the current row)', () => {
  it('rejects setting consumptionUom via PATCH when neither the patch nor the current row has unitsPerStockUom', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([[{ id: 'i1', orgId: 'org-1', consumptionUom: null, unitsPerStockUom: null }]]); // current row
    await expect(updateItem(ctx(db), 'i1', { consumptionUom: 'ml' })).rejects.toMatchObject({
      code: 'invalid_uom_config',
    });
  });

  it('allows setting consumptionUom via PATCH when the current row already has a unitsPerStockUom', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([
      [{ id: 'i1', orgId: 'org-1', consumptionUom: null, unitsPerStockUom: '500' }], // current row
      [{ id: 'i1', orgId: 'org-1', consumptionUom: 'ml', unitsPerStockUom: '500' }], // updated row
    ]);
    const row = await updateItem(ctx(db), 'i1', { consumptionUom: 'ml' });
    expect(row).toMatchObject({ consumptionUom: 'ml' });
  });
});

describe('updateWarehouse — default flag', () => {
  it('setting a default clears the previous one first (partial uniq would reject otherwise)', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([
      [], // clear-others update
      [{ id: 'w2', orgId: 'org-1', name: 'B', isDefault: true }], // update(...).returning()
    ]);
    const w = await updateWarehouse(ctx(db), 'w2', { isDefault: true });
    expect(w?.isDefault).toBe(true);
    expect(db.update).toHaveBeenCalledTimes(2);
  });
});

describe('updateWarehouse — archive / restore', () => {
  it('archiving sets archivedAt when the warehouse is not default, has no stock, and has no active children', async () => {
    const { db, resolveSequence } = createMockDb();
    const archivedAt = new Date('2026-08-23T00:00:00Z');
    resolveSequence([
      [{ isDefault: false }], // cur select
      [{ total: '0' }], // stk_bins qty sum
      [], // active children select — none
      [{ id: 'w2', orgId: 'org-1', name: 'B', isDefault: false, archivedAt }], // update(...).returning()
    ]);
    const w = await updateWarehouse(ctx(db), 'w2', { archived: true });
    expect(w?.archivedAt).toEqual(archivedAt);
  });

  it('restoring clears archivedAt without running the archive guards', async () => {
    const { db, resolve } = createMockDb();
    resolve([{ id: 'w2', orgId: 'org-1', name: 'B', archivedAt: null }]);
    const w = await updateWarehouse(ctx(db), 'w2', { archived: false });
    expect(w?.archivedAt).toBeNull();
    // No guard selects — the only DB call is the update itself.
    expect(db.select).not.toHaveBeenCalled();
  });

  it('rejects archiving the default warehouse', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([[{ isDefault: true }]]); // cur select
    await expect(updateWarehouse(ctx(db), 'w2', { archived: true })).rejects.toMatchObject({
      code: 'default_warehouse',
    });
  });

  it('rejects archiving a warehouse that still has stock', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([
      [{ isDefault: false }], // cur select
      [{ total: '5' }], // stk_bins qty sum — non-zero
    ]);
    await expect(updateWarehouse(ctx(db), 'w2', { archived: true })).rejects.toMatchObject({
      code: 'has_stock',
    });
  });

  it('rejects archiving a warehouse with active (non-archived) sub-warehouses', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([
      [{ isDefault: false }], // cur select
      [{ total: '0' }], // stk_bins qty sum
      [{ id: 'child-1' }], // active child found
    ]);
    await expect(updateWarehouse(ctx(db), 'w2', { archived: true })).rejects.toMatchObject({
      code: 'has_children',
    });
  });
});

describe('listWarehouses — archived filter', () => {
  it('excludes archived rows by default and includes them with includeArchived', async () => {
    const { db, resolve } = createMockDb();
    resolve([]);
    await listWarehouses(ctx(db));
    // org filter + isNull(archivedAt)
    expect(vi.mocked(and).mock.calls[0]?.length).toBe(2);

    resolve([]);
    await listWarehouses(ctx(db), { includeArchived: true });
    // org filter only
    expect(vi.mocked(and).mock.calls[1]?.length).toBe(1);
  });
});

describe('listItems — archived filter', () => {
  it('includes archived rows by default (Bundle F followup) and excludes them with includeArchived: false', async () => {
    const { db, resolve } = createMockDb();
    resolve([]);
    await listItems(ctx(db));
    // org filter only — default now INCLUDES archived rows.
    expect(vi.mocked(and).mock.calls[0]?.length).toBe(1);

    resolve([]);
    await listItems(ctx(db), { includeArchived: true });
    // org filter only
    expect(vi.mocked(and).mock.calls[1]?.length).toBe(1);

    resolve([]);
    await listItems(ctx(db), { includeArchived: false });
    // org filter + isNull(archivedAt) — pickers opt OUT explicitly.
    expect(vi.mocked(and).mock.calls[2]?.length).toBe(2);
  });
});

describe('archiveItems', () => {
  it('sets archivedAt on every matching id and returns the count', async () => {
    const { db, resolve } = createMockDb();
    resolve([{ id: 'i1' }, { id: 'i2' }]);
    const count = await archiveItems(ctx(db), ['i1', 'i2'], true);
    expect(count).toBe(2);
    expect(db.update).toHaveBeenCalledTimes(1);
  });

  it('clears archivedAt when restoring', async () => {
    const { db, resolve } = createMockDb();
    resolve([{ id: 'i1' }]);
    const count = await archiveItems(ctx(db), ['i1'], false);
    expect(count).toBe(1);
  });

  it('is a no-op for an empty id list (no DB call)', async () => {
    const { db } = createMockDb();
    const count = await archiveItems(ctx(db), [], true);
    expect(count).toBe(0);
    expect(db.update).not.toHaveBeenCalled();
  });
});

describe('itemOnHandInfo — qty + value aggregation', () => {
  it('maps each item to its summed on-hand qty and Σ(qty × valuationRate) value', async () => {
    const { db, resolve } = createMockDb();
    resolve([
      { itemId: 'i1', onHand: '15', value: '150.5', elsewhere: [{ warehouse: 'B', qty: 1 }] },
      { itemId: 'i2', onHand: '0', value: '0', elsewhere: [] },
    ]);
    const out = await itemOnHandInfo(ctx(db));
    expect(out.get('i1')).toEqual({
      qtyOnHand: 15,
      value: 150.5,
      elsewhere: [{ warehouse: 'B', qty: 1 }],
    });
    expect(out.get('i2')).toEqual({ qtyOnHand: 0, value: 0, elsewhere: [] });
    expect(out.get('missing')).toBeUndefined();
  });
});

describe('same-transaction seams (spec 124)', () => {
  const guardCtx = (db: unknown) => ctx(db);

  it('lockStockWrite takes stock-v1 first and the org authority lock second, in the caller transaction', async () => {
    const { db } = createMockDb();
    const tx = db as never;
    const calls: string[] = [];
    (db as unknown as { execute: (q: unknown) => Promise<void> }).execute = async (q) => {
      // The drizzle SQL object carries its text chunks; the literal differs per lock.
      calls.push(JSON.stringify(q));
    };
    await lockStockWrite(tx, guardCtx(db));
    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain('minion:stock-write:v1:');
    expect(calls[1]).toContain('hashtextextended');
    expect(calls[1]).not.toContain('minion:stock-write:v1:');
  });

  it('refuses a guard issued for another transaction or organization', async () => {
    const { db } = createMockDb();
    const other = createMockDb().db;
    const guard = await lockStockWrite(db as never, guardCtx(db));
    await expect(
      submitEntryInTx(other as never, guardCtx(other), guard, 'e1', actor),
    ).rejects.toMatchObject({ code: 'guard_mismatch' });
    await expect(
      cancelEntryInTx(db as never, { db: db as never, tenantId: 'org-2' }, guard, 'e1', actor),
    ).rejects.toMatchObject({ code: 'guard_mismatch' });
    await expect(
      createEntryInTx(
        other as never,
        guardCtx(other),
        guard,
        { type: 'receipt', lines: [] },
        actor,
      ),
    ).rejects.toMatchObject({ code: 'guard_mismatch' });
  });

  it('submitEntryInTx refuses a submitted entry by default and reports transitioned:false only with acceptSubmitted', async () => {
    const submitted = [{ id: 'e1', orgId: 'org-1', status: 'submitted', type: 'issue' }];
    const a = createMockDb();
    const guardA = await lockStockWrite(a.db as never, guardCtx(a.db));
    a.resolveSequence([submitted]);
    await expect(
      submitEntryInTx(a.db as never, guardCtx(a.db), guardA, 'e1', actor),
    ).rejects.toMatchObject({ code: 'not_draft' });

    const b = createMockDb();
    const guardB = await lockStockWrite(b.db as never, guardCtx(b.db));
    b.resolveSequence([submitted]);
    const result = await submitEntryInTx(b.db as never, guardCtx(b.db), guardB, 'e1', actor, {
      acceptSubmitted: true,
    });
    expect(result).toMatchObject({ transitioned: false, entry: { id: 'e1' } });
    // No event on an already-submitted entry.
    const sql = (
      b.db as unknown as { execute: { mock: { calls: unknown[][] } } }
    ).execute.mock.calls
      .map((c) => JSON.stringify(c[0]))
      .join('\n');
    expect(sql).not.toContain('stock.entry_submitted');
  });

  it('createEntryInTx rejects a malformed preallocated id before inserting', async () => {
    const { db } = createMockDb();
    const guard = await lockStockWrite(db as never, guardCtx(db));
    await expect(
      createEntryInTx(db as never, guardCtx(db), guard, { type: 'receipt', lines: [] }, actor, {
        entryId: 'not-a-uuid',
      }),
    ).rejects.toMatchObject({ code: 'invalid_entry_id' });
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('the public submitEntry still refuses a submitted entry (wrapper unchanged)', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([[{ id: 'e1', orgId: 'org-1', status: 'submitted', type: 'issue' }]]);
    await expect(submitEntry(ctx(db), 'e1', actor)).rejects.toMatchObject({ code: 'not_draft' });
  });
});
