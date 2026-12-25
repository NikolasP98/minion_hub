/**
 * Finances — invoices/items/clients, org settings, personal-org statement
 * imports + transactions, sync jobs, purchases (RCE) + periods.
 */
import { matrixUuid } from './ids';
import { WH_DEFAULT } from './stock';
import { ORG_BUSINESS, ORG_PERSONAL, userId } from './tenancy';
import type { SeedContext } from './db';

/** The materials of the till sale that is cancelled in the example of meta spec 219. */
export const ENTRY_TILL_RETURNED = matrixUuid('fin.costs.example-materials', 'QA-TILL-RETURNED');

const INVOICE_SUSII_PAID = matrixUuid('fin.invoice.susii-paid');
const INVOICE_PARTIAL = matrixUuid('fin.invoice.partial');
const INVOICE_PENDING = matrixUuid('fin.invoice.pending');
const INVOICE_VOID = matrixUuid('fin.invoice.void');
const INVOICE_SUNAT_SHADOW = matrixUuid('fin.invoice.sunat-sire-shadow');
const INVOICE_LINKED_FROM_BOOKING = matrixUuid('fin.invoice.linked-from-booking');

export async function seed(ctx: SeedContext): Promise<void> {
  const { sql, register, now } = ctx;
  const owner = userId('tenancy.user.owner');

  const invoices: Array<{
    matrixId: string;
    id: string;
    provider: string;
    providerRef: string;
    status: string;
    shadowed?: boolean;
  }> = [
    {
      matrixId: 'fin.invoice.susii-paid',
      id: INVOICE_SUSII_PAID,
      provider: 'susii',
      providerRef: 'QA-SUSII-0001',
      status: 'paid',
    },
    {
      matrixId: 'fin.invoice.partial',
      id: INVOICE_PARTIAL,
      provider: 'susii',
      providerRef: 'QA-SUSII-0002',
      status: 'partial',
    },
    {
      matrixId: 'fin.invoice.pending',
      id: INVOICE_PENDING,
      provider: 'susii',
      providerRef: 'QA-SUSII-0003',
      status: 'pending',
    },
    {
      matrixId: 'fin.invoice.void',
      id: INVOICE_VOID,
      provider: 'susii',
      providerRef: 'QA-SUSII-0004',
      status: 'void',
    },
    {
      matrixId: 'fin.invoice.sunat-sire-shadow',
      id: INVOICE_SUNAT_SHADOW,
      provider: 'sunat-sire',
      providerRef: 'QA-SUSII-0001',
      status: 'paid',
      shadowed: true,
    },
    {
      matrixId: 'fin.invoice.linked-from-booking',
      id: INVOICE_LINKED_FROM_BOOKING,
      provider: 'susii',
      providerRef: 'QA-SUSII-0005',
      status: 'paid',
    },
  ];
  for (const inv of invoices) {
    await sql`
      insert into fin_invoices (id, org_id, provider, provider_ref, number, issued_at, client_name, client_doc_type, client_doc_number, currency, subtotal, tax, total, status, shadowed)
      values (
        ${inv.id}, ${ORG_BUSINESS}, ${inv.provider}, ${inv.providerRef}, ${inv.providerRef}, ${now.toISOString()},
        'QA Invoice Client', 'DNI', '10000001', 'PEN', 100.00, 18.00, 118.00, ${inv.status}, ${inv.shadowed ?? false}
      )
      on conflict (org_id, provider, provider_ref) do update set status = excluded.status, shadowed = excluded.shadowed
    `;
    register(inv.matrixId, { table: 'fin_invoices', where: { id: inv.id } });
  }

  await sql`
    insert into fin_settings (org_id, currency, tax_rate, fx_mode, fx_manual_rate, sales_source)
    values (${ORG_BUSINESS}, 'PEN', 0.18, 'manual', 3.75, ${sql.json([{ from: '2026-05', source: 'till', taxRate: 0.18 }])})
    on conflict (org_id) do update set fx_mode = excluded.fx_mode, fx_manual_rate = excluded.fx_manual_rate,
      sales_source = coalesce(fin_settings.sales_source, excluded.sales_source)
  `;
  register('fin.settings.fx-manual', { table: 'fin_settings', where: { org_id: ORG_BUSINESS } });
  register('fin.settings.sales-source', {
    table: 'fin_settings',
    where: { org_id: ORG_BUSINESS },
  });

  // ── Personal-org statement imports (one per status incl. undone) ──────
  const importStatuses = [
    ['fin.statement.queued', 'queued'],
    ['fin.statement.parsing', 'parsing'],
    ['fin.statement.done', 'done'],
    ['fin.statement.failed', 'failed'],
    ['fin.statement.undone', 'undone'],
  ] as const;
  for (const [matrixId, status] of importStatuses) {
    const id = matrixUuid(matrixId);
    const sha = matrixUuid(matrixId, 'sha256').replace(/-/g, '');
    await sql`
      insert into fin_statement_imports (id, org_id, source_kind, content_sha256, parser_version, status, row_count, inserted_count, rejected_count, error_code, error_message, created_by, finished_at)
      values (
        ${id}, ${ORG_PERSONAL}, 'csv', ${sha}, 1, ${status},
        ${status === 'done' ? 2 : null}, ${status === 'done' ? 1 : null}, ${status === 'done' ? 1 : null},
        ${status === 'failed' ? 'PARSE_ERROR' : null}, ${status === 'failed' ? 'QA: malformed CSV row 3' : null},
        ${owner}, ${status === 'done' || status === 'failed' || status === 'undone' ? now.toISOString() : null}
      )
      on conflict (org_id, content_sha256) do update set status = excluded.status
    `;
    register(matrixId, { table: 'fin_statement_imports', where: { id } });
  }
  const doneImportId = matrixUuid('fin.statement.done');
  await sql`
    insert into fin_transactions (id, org_id, import_id, source_row, posted_on, description, signed_amount, currency, raw)
    values
      (${matrixUuid('fin.statement.done', 'row-1')}, ${ORG_PERSONAL}, ${doneImportId}, 1, '2026-01-05', 'QA accepted row', 150.00, 'PEN', ${sql.json({ rejected: false })}),
      (${matrixUuid('fin.statement.done', 'row-2')}, ${ORG_PERSONAL}, ${doneImportId}, 2, '2026-01-06', 'QA rejected row (unparseable amount)', 0, 'PEN', ${sql.json({ rejected: true, reason: 'unparseable amount' })})
    on conflict (import_id, source_row) do nothing
  `;

  const stuckJobId = matrixUuid('fin.sync.stuck-running');
  const staleHeartbeat = new Date(now.getTime() - 6 * 60 * 60 * 1000).toISOString();
  await sql`
    insert into fin_sync_jobs (id, org_id, provider, status, total, processed, started_at, heartbeat_at)
    values (${stuckJobId}, ${ORG_BUSINESS}, 'susii', 'running', 500, 120, ${staleHeartbeat}, ${staleHeartbeat})
    on conflict (id) do update set status = excluded.status, heartbeat_at = excluded.heartbeat_at
  `;
  register('fin.sync.stuck-running', { table: 'fin_sync_jobs', where: { id: stuckJobId } });

  const closedPeriodId = matrixUuid('fin.purchase.closed-period');
  await sql`
    insert into fin_purchase_periods (id, org_id, period, status, doc_count, base_gravada, igv, total)
    values (${closedPeriodId}, ${ORG_BUSINESS}, '202601', 'closed', 3, 1000.00, 180.00, 1180.00)
    on conflict (org_id, period) do update set status = excluded.status
  `;
  register('fin.purchase.closed-period', {
    table: 'fin_purchase_periods',
    where: { id: closedPeriodId },
  });

  const divergedPurchaseId = matrixUuid('fin.purchase.diverged');
  await sql`
    insert into fin_purchases (id, org_id, source, provider_ref, period, supplier_ruc, supplier_name, doc_type, serie, numero, period_status, sync_state, total)
    values (${divergedPurchaseId}, ${ORG_BUSINESS}, 'sunat', 'QA-RCE-0001', '202601', '20100000002', 'QA Supplier SAC', '01', 'F001', '123', 'closed', 'diverged', 236.00)
    on conflict (org_id, provider_ref) where provider_ref is not null do update set sync_state = excluded.sync_state
  `;
  register('fin.purchase.diverged', { table: 'fin_purchases', where: { id: divergedPurchaseId } });

  await seedCostsExample(ctx, owner);
}

/**
 * Worked example of meta spec 214 (March 2026, round made-up amounts):
 * sales 29,500 with 4,500 tax, materials 8,000, costs 9,703, result 7,297;
 * 12 March alone: 1,180 / 180 / 250 / 313 / 437; Sundays have no sales.
 * And of meta spec 219 (May 2026, sales from the till, see pos.ts): 12 May 1,062 / 162 / 250 / 313
 * / 337; on 14 May materials worth 20 come back: result -293.
 */
async function seedCostsExample({ sql, register }: SeedContext, owner: string): Promise<void> {
  const days = Array.from({ length: 31 }, (_, i) => `2026-03-${String(i + 1).padStart(2, '0')}`)
    .filter((day) => new Date(`${day}T12:00:00Z`).getUTCDay() !== 0)
    .map((day) => ({
      at: `${day}T12:00:00-05:00`,
      ref: `QA-COST-${day}`,
      ...(day === '2026-03-12'
        ? { total: 1180, tax: 180, material: 250 }
        : { total: 1132.8, tax: 172.8, material: 310 }),
    }));
  for (const { at, ref, total, tax } of days) {
    await sql`
      insert into fin_invoices (id, org_id, provider, provider_ref, number, issued_at, client_name, currency, subtotal, tax, total, status)
      values (${matrixUuid('fin.costs.example-month', ref)}, ${ORG_BUSINESS}, 'susii', ${ref}, ${ref}, ${at},
        'QA Invoice Client', 'PEN', ${total - tax}, ${tax}, ${total}, 'paid')
      on conflict (org_id, provider, provider_ref) do nothing
    `;
  }
  register('fin.costs.example-month', {
    table: 'fin_invoices',
    where: { id: matrixUuid('fin.costs.example-month', 'QA-COST-2026-03-12') },
  });

  // One unit costs 1.00: received on 1 March, used up day by day. Archived, so no picker offers it.
  const item = matrixUuid('fin.costs.example-materials', 'item');
  await sql`
    insert into stk_items (id, org_id, code, name, uom, archived_at)
    values (${item}, ${ORG_BUSINESS}, 'QA-CEX', 'QA Cost Example Material', 'unit', '2026-09-01T12:00:00Z')
    on conflict (org_id, code) do nothing
  `;
  let left = days.reduce((sum, day) => sum + day.material, 0);
  const moves = [
    { type: 'receipt', ref: 'receipt', at: '2026-03-01T08:00:00-05:00', qty: left, after: left },
    ...days.map((day) => ({
      type: 'issue',
      ref: day.ref,
      at: day.at,
      qty: -day.material,
      after: (left -= day.material),
    })),
    { type: 'receipt', ref: 'till-receipt', at: '2026-05-01T08:00:00-05:00', qty: 250, after: 250 },
    { type: 'issue', ref: 'QA-TILL-USED', at: '2026-05-12T12:00:00-05:00', qty: -230, after: 20 },
    { type: 'issue', ref: 'QA-TILL-RETURNED', at: '2026-05-12T12:00:00-05:00', qty: -20, after: 0 },
    // Like the till: the return is a second row on the same entry, on the day it happens.
    { type: 'issue', ref: 'QA-TILL-RETURNED', at: '2026-05-14T12:00:00-05:00', qty: 20, after: 20 },
  ];
  for (const { type, ref, at, qty, after } of moves) {
    const status = ref === 'QA-TILL-RETURNED' ? 'cancelled' : 'submitted';
    const entry = matrixUuid('fin.costs.example-materials', ref);
    await sql`
      insert into stk_entries (id, org_id, human_id, type, status, note, posted_at, created_by)
      values (${entry}, ${ORG_BUSINESS}, ${`STE-${ref}`}, ${type}, ${status}, 'fin.costs.example-materials', ${at}, ${owner})
      on conflict (id) do nothing
    `;
    await sql`
      insert into stk_ledger (org_id, item_id, warehouse_id, entry_id, qty_delta, qty_after, valuation_rate, value_delta, posted_at)
      select ${ORG_BUSINESS}, ${item}, ${WH_DEFAULT}, ${entry}, ${qty}, ${after}, 1, ${qty}, ${at}
      where not exists (select 1 from stk_ledger where entry_id = ${entry} and posted_at = ${at})
    `;
  }
  await sql`
    insert into stk_bins (org_id, item_id, warehouse_id, qty, valuation_rate)
    values (${ORG_BUSINESS}, ${item}, ${WH_DEFAULT}, 20, 1)
    on conflict (org_id, item_id, warehouse_id) do nothing
  `;
  register('fin.costs.example-materials', {
    table: 'stk_entries',
    where: { id: matrixUuid('fin.costs.example-materials', 'QA-COST-2026-03-12') },
  });

  const costs = [
    { key: 'rent', type: 'rent', amount: 3100, cadence: 'monthly', to: null, removed: null },
    {
      key: 'salaries',
      type: 'salaries',
      amount: 6200,
      cadence: 'monthly',
      to: null,
      removed: null,
    },
    {
      key: 'electricity',
      type: 'electricity',
      amount: 310,
      cadence: 'once',
      to: '2026-03-31',
      removed: null,
    },
    { key: 'water', type: 'water', amount: 93, cadence: 'once', to: '2026-03-31', removed: null },
    {
      key: 'may-bill',
      type: 'electricity',
      amount: 403,
      cadence: 'once',
      from: '2026-05-01',
      to: '2026-05-31',
      removed: null,
    },
    {
      key: 'removed',
      type: 'water',
      amount: 930,
      cadence: 'once',
      to: '2026-03-31',
      removed: '2026-04-02T12:00:00-05:00',
    },
  ];
  for (const cost of costs) {
    const matrixId = `fin.costs.${cost.key}`;
    const id = matrixUuid(matrixId);
    await sql`
      insert into fin_costs (id, org_id, type_id, amount, currency, cadence, covers_from, covers_to, created_by, voided_by, voided_at)
      values (${id}, ${ORG_BUSINESS}, ${cost.type}, ${cost.amount}, 'PEN', ${cost.cadence}, ${cost.from ?? '2026-03-01'}, ${cost.to},
        ${owner}, ${cost.removed ? owner : null}, ${cost.removed})
      on conflict (id) do nothing
    `;
    register(matrixId, { table: 'fin_costs', where: { id } });
  }
}
