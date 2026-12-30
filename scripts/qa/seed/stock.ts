/**
 * Stock — warehouses, items, the receipt→issue→transfer→adjustment→cancelled
 * entry chain (+ the ledger/bin rows that chain produces), accruals,
 * consumption mappings, and one item-composition edge.
 *
 * The duplicate-invoiceId entry (`stock.entry.issue-duplicate-invoice-id`) is
 * deliberately NOT inserted here — the whole point of that matrix id is that
 * the insert must FAIL against `stk_entries_org_active_invoice_issue_uniq`.
 * `seed.contract.test.ts` performs that insert itself and asserts the unique
 * violation; this module only hands it the exact invoiceId to collide with
 * (`CHAIN_INVOICE_ID` below).
 */
import { STOCK_COUNT_CAPTURE_ID } from '../../../src/lib/routes/capture-fixtures';
import { matrixUuid, humanId } from './ids';
import { ORG_BUSINESS, ORG_MODULES_OFF, userId } from './tenancy';
import { PRODUCT_TRACKED, PRODUCT_RAW_MATERIAL_LINK, PRODUCT_CONSUMPTION_2_ITEMS } from './catalog';
import type { SeedContext } from './db';

export const WH_DEFAULT = matrixUuid('stock.warehouse.default');
export const WH_CHILD = matrixUuid('stock.warehouse.child');
export const WH_ARCHIVED = matrixUuid('stock.warehouse.archived');

export const ITEM_UOM_CONVERSION = matrixUuid('stock.item.uom-conversion');
export const ITEM_RECIPE_PARENT = matrixUuid('stock.item.recipe-with-optional-child', 'parent');
export const ITEM_RECIPE_CHILD = matrixUuid('stock.item.recipe-with-optional-child', 'child');
export const ITEM_LOW_STOCK = matrixUuid('stock.item.low-stock');
export const ITEM_ARCHIVED = matrixUuid('stock.item.archived');
export const ITEM_TRACKED = matrixUuid('catalog.product.tracked', 'stk-item');
export const ITEM_RAW_MATERIAL_PARENT = matrixUuid('catalog.product.raw-material-link', 'stk-item');
export const ITEM_RAW_MATERIAL_CHILD = matrixUuid(
  'catalog.product.raw-material-link',
  'raw-material-child',
);
export const ITEM_CONSUMPTION_A = matrixUuid('stock.consumption.two-items', 'item-a');
export const ITEM_CONSUMPTION_B = matrixUuid('stock.consumption.two-items', 'item-b');
export const ITEM_CHAIN = matrixUuid('stock.entry.receipt', 'chain-item');

export const CHAIN_INVOICE_ID = 'INV-QA-DUP-0001';

const ENTRY_RECEIPT = matrixUuid('stock.entry.receipt');
const ENTRY_ISSUE = matrixUuid('stock.entry.issue');
const ENTRY_TRANSFER = matrixUuid('stock.entry.transfer');
const ENTRY_ADJUSTMENT = matrixUuid('stock.entry.adjustment');
const ENTRY_CANCELLED = matrixUuid('stock.entry.cancelled');

export async function seed(ctx: SeedContext): Promise<void> {
  const { sql, register, now } = ctx;
  for (const [org, suffix] of [
    [ORG_BUSINESS, 'a'],
    [ORG_MODULES_OFF, 'b'],
  ] as const) {
    const warehouse = matrixUuid(`stock.periodic.schedule.${suffix}`, 'warehouse');
    const item = matrixUuid(`stock.periodic.schedule.${suffix}`, 'item');
    const schedule = matrixUuid(`stock.periodic.schedule.${suffix}`);
    await sql`insert into stk_warehouses(id,org_id,name) values(${warehouse},${org},'Synthetic count warehouse') on conflict(id) do nothing`;
    await sql`insert into stk_items(id,org_id,code,name,uom) values(${item},${org},${`COUNT-${suffix}`},'Synthetic count item','unit') on conflict(id) do nothing`;
    await sql`insert into stk_count_schedules(id,org_id,warehouse_id,name,item_ids,interval_days,next_due_at,created_by)
      values(${schedule},${org},${warehouse},'Synthetic periodic count',${JSON.stringify([item])}::jsonb,7,${now.toISOString()},${userId('tenancy.user.counts-two-orgs')}) on conflict(id) do nothing`;
    register(`stock.periodic.schedule.${suffix}`, {
      table: 'stk_count_schedules',
      where: { id: schedule },
    });
    if (suffix === 'a') {
      const lines = JSON.stringify([
        {
          itemId: item,
          name: 'Synthetic count item',
          uom: 'unit',
          systemQty: '0',
          countedQty: null,
        },
      ]);
      await sql`insert into stk_count_occurrences(id,org_id,schedule_id,warehouse_id,due_at,opened_at,lines,alert_capability)
        values(${STOCK_COUNT_CAPTURE_ID},${org},${schedule},${warehouse},${now.toISOString()},${now.toISOString()},${lines}::jsonb,'stock:edit') on conflict(id) do nothing`;
      register('stock.periodic.occurrence.a', {
        table: 'stk_count_occurrences',
        where: { id: STOCK_COUNT_CAPTURE_ID },
      });
    }
  }
  const createdBy = userId('tenancy.user.owner');

  await sql`
    insert into stk_warehouses (id, org_id, name, parent_id, is_default, archived_at)
    values
      (${WH_DEFAULT}, ${ORG_BUSINESS}, 'QA Main Warehouse', null, true, null),
      (${WH_CHILD}, ${ORG_BUSINESS}, 'QA Sub Warehouse', ${WH_DEFAULT}, false, null),
      (${WH_ARCHIVED}, ${ORG_BUSINESS}, 'QA Archived Warehouse', null, false, ${now.toISOString()})
    on conflict (id) do update set name = excluded.name, archived_at = excluded.archived_at
  `;
  register('stock.warehouse.default', { table: 'stk_warehouses', where: { id: WH_DEFAULT } });
  register('stock.warehouse.child', { table: 'stk_warehouses', where: { id: WH_CHILD } });
  register('stock.warehouse.archived', { table: 'stk_warehouses', where: { id: WH_ARCHIVED } });

  const items: Array<{
    matrixId?: string;
    id: string;
    code: string;
    name: string;
    uom: string;
    consumptionUom?: string;
    unitsPerStockUom?: string;
    reorderLevel?: string;
    /** `archived_at` set — hidden from pickers, still resolvable for history (2026-09-28 migration). */
    archived?: boolean;
  }> = [
    {
      matrixId: 'stock.item.uom-conversion',
      id: ITEM_UOM_CONVERSION,
      code: 'QA-UOM',
      name: 'QA Box-to-Unit Item',
      uom: 'box',
      consumptionUom: 'unit',
      unitsPerStockUom: '24',
    },
    {
      matrixId: 'stock.item.recipe-with-optional-child',
      id: ITEM_RECIPE_PARENT,
      code: 'QA-RCP',
      name: 'QA Recipe Parent Item',
      uom: 'unit',
    },
    { id: ITEM_RECIPE_CHILD, code: 'QA-RCC', name: 'QA Recipe Optional Child', uom: 'unit' },
    {
      matrixId: 'stock.item.low-stock',
      id: ITEM_LOW_STOCK,
      code: 'QA-LOW',
      name: 'QA Low Stock Item',
      uom: 'unit',
      reorderLevel: '20',
    },
    {
      id: ITEM_TRACKED,
      code: 'QA-TRK',
      name: 'QA Tracked Item',
      uom: 'ml',
    },
    {
      id: ITEM_RAW_MATERIAL_PARENT,
      code: 'QA-RMP',
      name: 'QA Raw-Material-Linked Item',
      uom: 'unit',
    },
    { id: ITEM_RAW_MATERIAL_CHILD, code: 'QA-RMC', name: 'QA Raw Material', uom: 'ml' },
    { id: ITEM_CONSUMPTION_A, code: 'QA-CSA', name: 'QA Consumption Item A', uom: 'ml' },
    { id: ITEM_CONSUMPTION_B, code: 'QA-CSB', name: 'QA Consumption Item B', uom: 'unit' },
    { id: ITEM_CHAIN, code: 'QA-CHN', name: 'QA Entry-Chain Item', uom: 'unit' },
    {
      matrixId: 'stock.item.archived',
      id: ITEM_ARCHIVED,
      code: 'QA-ARC',
      name: 'QA Archived Item',
      uom: 'unit',
      archived: true,
    },
  ];
  for (const it of items) {
    await sql`
      insert into stk_items (id, org_id, code, name, uom, consumption_uom, units_per_stock_uom, reorder_level, archived_at)
      values (
        ${it.id}, ${ORG_BUSINESS}, ${it.code}, ${it.name}, ${it.uom},
        ${it.consumptionUom ?? null}, ${it.unitsPerStockUom ?? null}, ${it.reorderLevel ?? null},
        ${it.archived ? new Date('2026-09-01T12:00:00Z') : null}
      )
      on conflict (org_id, code) do update set name = excluded.name, reorder_level = excluded.reorder_level, archived_at = excluded.archived_at
    `;
    if (it.matrixId) register(it.matrixId, { table: 'stk_items', where: { id: it.id } });
  }

  const countId = matrixUuid('stock.count.draft');
  const countLineId = matrixUuid('stock.count.line');
  await sql`
    insert into stk_counts (id, org_id, human_id, warehouse_id, counted_at, created_by)
    values (${countId}, ${ORG_BUSINESS}, ${humanId('CNT', 'stock.count.draft')},
      ${WH_DEFAULT}, ${now.toISOString()}, ${createdBy})
    on conflict (id) do nothing
  `;
  await sql`
    insert into stk_count_lines (id, org_id, count_id, item_id, warehouse_id, counted_qty)
    values (${countLineId}, ${ORG_BUSINESS}, ${countId}, ${ITEM_CHAIN}, ${WH_DEFAULT}, 0)
    on conflict (id) do nothing
  `;
  register('stock.count.draft', { table: 'stk_counts', where: { id: countId, status: 'draft' } });
  register('stock.count.line', { table: 'stk_count_lines', where: { id: countLineId } });

  await sql`
    insert into stk_item_components (org_id, parent_item_id, child_item_id, qty, optional, default_included)
    values (${ORG_BUSINESS}, ${ITEM_RECIPE_PARENT}, ${ITEM_RECIPE_CHILD}, 1, true, false)
    on conflict (org_id, parent_item_id, child_item_id) do update set optional = excluded.optional
  `;
  await sql`
    insert into stk_item_components (org_id, parent_item_id, child_item_id, qty, optional, default_included)
    values (${ORG_BUSINESS}, ${ITEM_RAW_MATERIAL_PARENT}, ${ITEM_RAW_MATERIAL_CHILD}, 5, false, true)
    on conflict (org_id, parent_item_id, child_item_id) do update set qty = excluded.qty
  `;

  // Low-stock: bin sitting under reorder_level (20).
  await sql`
    insert into stk_bins (org_id, item_id, warehouse_id, qty, valuation_rate)
    values (${ORG_BUSINESS}, ${ITEM_LOW_STOCK}, ${WH_DEFAULT}, 5, 4.00)
    on conflict (org_id, item_id, warehouse_id) do update set qty = excluded.qty
  `;

  // ── Entry chain: receipt(+20) -> transfer(-5/+5) -> adjustment(+2) -> issue(-17) -> cancelled.
  async function entry(
    matrixId: string,
    id: string,
    type: string,
    status: string,
    metadata: Record<string, string>,
  ) {
    await sql`
      insert into stk_entries (id, org_id, human_id, type, status, note, posted_at, created_by, metadata)
      values (
        ${id}, ${ORG_BUSINESS}, ${humanId('STE', matrixId)}, ${type}, ${status}, ${matrixId},
        ${status === 'submitted' ? now.toISOString() : null}, ${createdBy}, ${sql.json(metadata)}
      )
      on conflict (id) do update set status = excluded.status, metadata = excluded.metadata
    `;
    register(matrixId, { table: 'stk_entries', where: { id } });
  }

  // stk_ledger is APPEND-ONLY (bigserial id, no update/delete grant) — there is
  // no natural key to `on conflict` against, so idempotency has to be an
  // application-level guard: only insert a ledger row for this
  // (entry_id, warehouse_id) pair if one doesn't already exist. Without this,
  // every re-run of the seed would append a fresh row forever.
  async function ledgerRow(
    itemId: string,
    warehouseId: string,
    entryId: string,
    qtyDelta: number,
    qtyAfter: number,
    valuationRate: number,
    valueDelta: number,
  ) {
    await sql`
      insert into stk_ledger (org_id, item_id, warehouse_id, entry_id, qty_delta, qty_after, valuation_rate, value_delta)
      select ${ORG_BUSINESS}, ${itemId}, ${warehouseId}, ${entryId}, ${qtyDelta}, ${qtyAfter}, ${valuationRate}, ${valueDelta}
      where not exists (select 1 from stk_ledger where entry_id = ${entryId} and warehouse_id = ${warehouseId})
    `;
  }

  // Linked to the seeded SUNAT purchase (fin.purchase.diverged) — exercises the
  // receipt ↔ purchase Document link on /stock/entries (slice 2, Bundle D).
  await entry('stock.entry.receipt', ENTRY_RECEIPT, 'receipt', 'submitted', {
    purchaseId: matrixUuid('fin.purchase.diverged'),
    providerRef: 'F001-123',
  });
  await sql`
    insert into stk_entry_lines (id, org_id, entry_id, item_id, qty, uom, rate, to_warehouse_id, line_no)
    values (${matrixUuid('stock.entry.receipt', 'line')}, ${ORG_BUSINESS}, ${ENTRY_RECEIPT}, ${ITEM_CHAIN}, 20, 'unit', 5.00, ${WH_DEFAULT}, 0)
    on conflict (id) do nothing
  `;
  await ledgerRow(ITEM_CHAIN, WH_DEFAULT, ENTRY_RECEIPT, 20, 20, 5.0, 100.0);

  await entry('stock.entry.transfer', ENTRY_TRANSFER, 'transfer', 'submitted', {});
  await sql`
    insert into stk_entry_lines (id, org_id, entry_id, item_id, qty, uom, from_warehouse_id, to_warehouse_id, line_no)
    values (${matrixUuid('stock.entry.transfer', 'line')}, ${ORG_BUSINESS}, ${ENTRY_TRANSFER}, ${ITEM_CHAIN}, 5, 'unit', ${WH_DEFAULT}, ${WH_CHILD}, 0)
    on conflict (id) do nothing
  `;
  await ledgerRow(ITEM_CHAIN, WH_DEFAULT, ENTRY_TRANSFER, -5, 15, 5.0, -25.0);
  await ledgerRow(ITEM_CHAIN, WH_CHILD, ENTRY_TRANSFER, 5, 5, 5.0, 25.0);

  await entry('stock.entry.adjustment', ENTRY_ADJUSTMENT, 'adjustment', 'submitted', {});
  await sql`
    insert into stk_entry_lines (id, org_id, entry_id, item_id, qty, uom, rate, to_warehouse_id, line_no)
    values (${matrixUuid('stock.entry.adjustment', 'line')}, ${ORG_BUSINESS}, ${ENTRY_ADJUSTMENT}, ${ITEM_CHAIN}, 2, 'unit', 6.00, ${WH_DEFAULT}, 0)
    on conflict (id) do nothing
  `;
  await ledgerRow(ITEM_CHAIN, WH_DEFAULT, ENTRY_ADJUSTMENT, 2, 17, 5.12, 12.0);

  await entry('stock.entry.issue', ENTRY_ISSUE, 'issue', 'submitted', {
    invoiceId: CHAIN_INVOICE_ID,
  });
  // stock.entry.issue-duplicate-invoice-id has no row of its own (see the file
  // header) — it "materializes" as the original issue entry its variant is
  // designed to collide with, so orchestrator coverage stays honest while the
  // real behavioral assertion (the insert must fail) lives in the contract test.
  register('stock.entry.issue-duplicate-invoice-id', {
    table: 'stk_entries',
    where: { id: ENTRY_ISSUE },
  });
  await sql`
    insert into stk_entry_lines (id, org_id, entry_id, item_id, qty, uom, from_warehouse_id, line_no)
    values (${matrixUuid('stock.entry.issue', 'line')}, ${ORG_BUSINESS}, ${ENTRY_ISSUE}, ${ITEM_CHAIN}, 17, 'unit', ${WH_DEFAULT}, 0)
    on conflict (id) do nothing
  `;
  await ledgerRow(ITEM_CHAIN, WH_DEFAULT, ENTRY_ISSUE, -17, 0, 5.12, -87.04);
  await sql`
    insert into stk_bins (org_id, item_id, warehouse_id, qty, valuation_rate)
    values
      (${ORG_BUSINESS}, ${ITEM_CHAIN}, ${WH_DEFAULT}, 0, 5.12),
      (${ORG_BUSINESS}, ${ITEM_CHAIN}, ${WH_CHILD}, 5, 5.00)
    on conflict (org_id, item_id, warehouse_id) do update set qty = excluded.qty, valuation_rate = excluded.valuation_rate
  `;
  register('stock.bin.zero', {
    table: 'stk_bins',
    where: { org_id: ORG_BUSINESS, item_id: ITEM_CHAIN, warehouse_id: WH_DEFAULT, qty: 0 },
  });

  await entry('stock.entry.cancelled', ENTRY_CANCELLED, 'adjustment', 'cancelled', {});

  // Spec 124: one immutable correction receipt (cancelled entry -> its replacement). Synthetic
  // linkage only; the payload hashes are fixed digests of the fixture ids, not production evidence.
  const correctionId = matrixUuid('stock.correction.receipt-replace');
  await sql`
    insert into stk_corrections (id, org_id, operation_key, kind, source_type, source_id,
      source_entry_id, replacement_entry_id, payload_hash, preview_hash, reason, actor_id,
      before, intended, after, applied_at)
    values (${correctionId}, ${ORG_BUSINESS}, ${matrixUuid('stock.correction.receipt-replace', 'key')},
      'receipt_replace', 'stock_receipt', ${ENTRY_CANCELLED}, ${ENTRY_CANCELLED}, ${ENTRY_RECEIPT},
      ${'a'.repeat(64)}, ${'b'.repeat(64)}, 'QA fixture: quantity typed wrong', ${createdBy},
      ${sql.json({ fixture: true })}, ${sql.json({ fixture: true })}, ${sql.json({ fixture: true })}, ${now.toISOString()})
    on conflict (id) do nothing
  `;
  register('stock.correction.receipt-replace', {
    table: 'stk_corrections',
    where: { id: correctionId },
  });

  // Spec 140 S1 (pairs with 20261124100000_record_lock_policy.sql): one explicit default policy row
  // (month close only, what an org without a row gets) and one refused-correction audit event.
  await sql`
    insert into org_lock_policy (org_id, month_enabled, days_enabled, days, sunat_enabled, webhook_enabled)
    values (${ORG_BUSINESS}, true, false, null, false, false)
    on conflict (org_id) do nothing
  `;
  register('stock.lock-policy.default', {
    table: 'org_lock_policy',
    where: { org_id: ORG_BUSINESS },
  });
  const lockEventId = matrixUuid('stock.lock-event.refused');
  await sql`
    insert into org_lock_events (id, org_id, action, record_type, record_id, rules, actor_kind, actor_id, actor_name, detail)
    values (${lockEventId}, ${ORG_BUSINESS}, 'refused', 'stock_receipt', ${ENTRY_RECEIPT},
      ${sql.json([{ rule: 'month', kind: 'month', unlockable: true, period: '2026-09' }])},
      'person', ${createdBy}, 'QA fixture', ${sql.json({ fixture: true })})
    on conflict (id) do nothing
  `;
  register('stock.lock-event.refused', { table: 'org_lock_events', where: { id: lockEventId } });

  // ── Accruals — soft refs to bookings scheduling.ts creates (no FK, order-independent).
  const bookingOpen = matrixUuid('sched.booking.accepted');
  const bookingRealized = matrixUuid('sched.booking.completed');
  const bookingReleased = matrixUuid('sched.booking.cancelled');
  const accrualOpen = matrixUuid('stock.accrual.open');
  const accrualRealized = matrixUuid('stock.accrual.realized');
  const accrualReleased = matrixUuid('stock.accrual.released');
  await sql`
    insert into stk_accruals (id, org_id, source, source_id, fin_product_id, item_id, warehouse_id, qty_consumption, qty, est_unit_cost, est_value, status, realized_entry_id, realized_at, released_at)
    values
      (${accrualOpen}, ${ORG_BUSINESS}, 'booking', ${bookingOpen}, ${PRODUCT_TRACKED}, ${ITEM_CONSUMPTION_A}, ${WH_DEFAULT}, 5, 5, 4.00, 20.00, 'open', null, null, null),
      (${accrualRealized}, ${ORG_BUSINESS}, 'booking', ${bookingRealized}, ${PRODUCT_TRACKED}, ${ITEM_CONSUMPTION_A}, ${WH_DEFAULT}, 5, 5, 4.00, 20.00, 'realized', ${ENTRY_ISSUE}, ${now.toISOString()}, null),
      (${accrualReleased}, ${ORG_BUSINESS}, 'booking', ${bookingReleased}, ${PRODUCT_TRACKED}, ${ITEM_CONSUMPTION_A}, ${WH_DEFAULT}, 5, 5, 4.00, 20.00, 'released', null, null, ${now.toISOString()})
    on conflict (org_id, source, source_id, item_id) do update set status = excluded.status
  `;
  register('stock.accrual.open', { table: 'stk_accruals', where: { id: accrualOpen } });
  register('stock.accrual.realized', { table: 'stk_accruals', where: { id: accrualRealized } });
  register('stock.accrual.released', { table: 'stk_accruals', where: { id: accrualReleased } });

  await seedStockWorkReceipt(ctx);

  await sql`
    insert into stk_consumption (org_id, fin_product_id, item_id, qty_per_unit)
    values
      (${ORG_BUSINESS}, ${PRODUCT_CONSUMPTION_2_ITEMS}, ${ITEM_CONSUMPTION_A}, 2.5),
      (${ORG_BUSINESS}, ${PRODUCT_CONSUMPTION_2_ITEMS}, ${ITEM_CONSUMPTION_B}, 1),
      -- A product's backing item is a 1-stock-unit recipe row (meta spec 024).
      (${ORG_BUSINESS}, ${PRODUCT_TRACKED}, ${ITEM_TRACKED}, 1),
      (${ORG_BUSINESS}, ${PRODUCT_RAW_MATERIAL_LINK}, ${ITEM_RAW_MATERIAL_PARENT}, 1)
    on conflict (org_id, fin_product_id, item_id) do update set qty_per_unit = excluded.qty_per_unit
  `;
  register('stock.consumption.two-items', {
    table: 'stk_consumption',
    where: {
      org_id: ORG_BUSINESS,
      fin_product_id: PRODUCT_CONSUMPTION_2_ITEMS,
      item_id: ITEM_CONSUMPTION_A,
    },
  });
}

/** Terminal prospective receipt, separately callable by the native seed smoke. */
export async function seedStockWorkReceipt(ctx: Pick<SeedContext, 'sql' | 'register' | 'now'>) {
  const { sql, register, now } = ctx;
  const createdBy = userId('tenancy.user.owner');
  const bookingReleased = matrixUuid('sched.booking.cancelled');
  const stockJob = matrixUuid('stock.work.job.done');
  const stockRevision = matrixUuid('stock.work.settled');
  await sql`insert into bg_jobs(id,tenant_id,user_id,type,ref_id,status,cursor,created_at,updated_at,finished_at)
    values(${stockJob},${ORG_BUSINESS},${createdBy},'booking_stock',${bookingReleased},'done',
      ${JSON.stringify({ source: 'booking', sourceId: bookingReleased, revision: stockRevision })},
      ${now.getTime()},${now.getTime()},${now.getTime()})
    on conflict(id) do nothing`;
  await sql`insert into stock_work_intents(org_id,source,source_id,revision,job_id,payload,state)
    values(${ORG_BUSINESS},'booking',${bookingReleased},${stockRevision},${stockJob},
      ${sql.json({ kind: 'booking_release' })},'settled')
    on conflict(org_id,source,source_id) do update set state='settled',job_id=excluded.job_id,revision=excluded.revision`;
  register('stock.work.job.done', { table: 'bg_jobs', where: { id: stockJob } });
  register('stock.work.settled', {
    table: 'stock_work_intents',
    where: { org_id: ORG_BUSINESS, source: 'booking', source_id: bookingReleased },
  });
}
