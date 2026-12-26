import { createHash, randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { installStockCostTestWriter } from '../test-utils/stock-cost-test-writer';
import { syntheticStockDeploymentPin } from '../test-utils/stock-cost-deployment-test-pin';
import type { CoreCtx } from '$server/auth/core-ctx';
import { withOrgCore } from '$server/db/with-org-core';
import { loadAuditStockFacet } from './pos/accounts/audit.closure';
import { financeSummary, revenueSeries } from './finance.service';
import { committedSpend } from './stock-accruals.service';
import {
  businessTableQueryText,
  getBusinessKnowledgeDomain,
} from './brain-business-corpus.service';
import {
  openCorrectionNativeChild,
  type CorrectionNativeChild,
} from './stock-corrections.native-setup';
import {
  activateStockCostRestatement,
  readStockCostPolicyHashInTx,
} from './stock-cost-activation.service';
import { costReaderProtocol, requiredCostReaders } from './stock-cost-activation.contract';
import { readStockCostComparison } from './stock-cost-comparison.service';
import {
  readCostSourceSnapshot,
  stageStockCostRestatementDraft,
} from './stock-cost-restatement-draft.service';
import {
  cancelEntry,
  createEntry,
  getBins,
  getEntry,
  itemSupplyInfo,
  rebuildBins,
  submitEntry,
} from './stock.service';
import type { DraftCommand } from './stock-cost-restatement-draft.logic';

const { invalidate } = vi.hoisted(() => ({
  invalidate: vi.fn(async (_tags: string[]) => undefined),
}));
vi.mock('@minion-stack/cache', () => ({
  cached: (_key: unknown, _opts: unknown, fn: () => unknown) => fn(),
  keys: { hub: () => 'item52-native-fixture' },
  tags: { tenantDomain: (id: string, domain: string) => [`${id}:${domain}`] },
  invalidateTags: invalidate,
}));

let child: CorrectionNativeChild;
let app: postgres.Sql;

beforeAll(async () => {
  child = await openCorrectionNativeChild();
  await installStockCostTestWriter(child.owner);
  app = postgres(child.url.href, { max: 2, prepare: false, onnotice: () => undefined });
}, 240_000);
afterAll(async () => {
  await app?.end({ timeout: 5 });
  await child?.close();
});

it('keeps the real Hub reports as posted while effective issue, cancellation, rebuild and POS evidence agree', async () => {
  const [org, profile, member, wh, item, held, other, bookingId, ticketId] = Array.from(
    { length: 9 },
    () => randomUUID(),
  );
  const db = drizzle(app) as CoreCtx['db'];
  const ctx = { db, tenantId: org, profileId: profile };
  const actor = { id: profile, name: 'Fixture owner' };
  const owner = child.owner;
  await owner`insert into public.organizations (id,name) values (${org},'synthetic cost fixture')`;
  for (const [id, role] of [
    [profile, 'owner'],
    [member, 'member'],
  ]) {
    await owner`insert into auth.users (id,email) values (${id},${id + '@test.invalid'})`;
    await owner`insert into public.profiles (id,email) values (${id},${id + '@test.invalid'})`;
    await owner`insert into public.organization_members (organization_id,profile_id,role) values (${org},${id},${role})`;
  }
  await owner`insert into public.fin_settings (org_id,timezone) values (${org},'America/Lima')`;
  await owner`insert into public.stk_warehouses (id,org_id,name,is_default) values (${wh},${org},'Synthetic bin',true)`;
  for (const [id, code] of [
    [item, 'APPROVED'],
    [held, 'HELD'],
    [other, 'OTHER'],
  ]) {
    await owner`insert into public.stk_items (id,org_id,code,name) values (${id},${org},${code},${code})`;
  }
  async function receipt(id: string, qty: number, rate: number) {
    const draft = await createEntry(
      ctx,
      { type: 'receipt', lines: [{ itemId: id, qty, rate, toWarehouseId: wh }] },
      actor,
    );
    return submitEntry(ctx, draft.id, actor);
  }
  async function issue(qty: number) {
    const draft = await createEntry(
      ctx,
      {
        type: 'issue',
        metadata: { sourceId: bookingId },
        lines: [{ itemId: item, qty, fromWarehouseId: wh }],
      },
      actor,
    );
    return submitEntry(ctx, draft.id, actor);
  }
  const original = await receipt(item, 10, 10);
  await receipt(held, 3, 7);
  await receipt(other, 4, 4);
  const withdrawn = await issue(2);
  const [line] = await owner<
    { id: string }[]
  >`select id from stk_entry_lines where entry_id=${original.id}`;
  const fileId = 'item52-native-synthetic';
  const fileKey = `${org}/attachments/${fileId}/synthetic.pdf`;
  await owner`insert into public.files (id,tenant_id,uploaded_by,b2_file_key,file_name,content_type,size_bytes)
    values (${fileId},${org},${profile},${fileKey},'synthetic.pdf','application/pdf',20)`;
  await owner`insert into public.attachment_links (org_id,object_type,object_id,file_id)
    values (${org},'stk_entry',${original.id},${fileId})`;
  const [accrual] = await owner<{ id: string }[]>`insert into public.stk_accruals
    (org_id,source,source_id,item_id,warehouse_id,qty_consumption,qty,est_unit_cost,est_value,status)
    values (${org},'booking',${bookingId},${item},${wh},2,2,10,20,'open') returning id`;
  const proof = 'a'.repeat(64);
  const scope = [
    {
      itemId: item,
      receiptId: original.id,
      receiptLineId: line.id,
      fileId,
      fileSha256: proof,
      approvedRate: '20',
    },
  ];
  const source = await withOrgCore(ctx, async (tx) => ({
    ...(await readCostSourceSnapshot(tx, org, scope)),
    policy: await readStockCostPolicyHashInTx(tx, org),
  }));
  const changes: DraftCommand['changes'] = [
    ...source.basis.ledger.map((l) => ({
      kind: 'ledger' as const,
      key: l.id,
      before: [l.value_delta, l.valuation_rate],
      after: [l.entry_id === original.id ? '200' : '-40', '20'],
    })),
    { kind: 'line', key: line.id, before: ['10'], after: ['20'] },
    { kind: 'bin', key: `${item}:${wh}`, before: ['10'], after: ['20'] },
    { kind: 'accrual', key: accrual.id, before: ['10', '20', null], after: ['20', '40', null] },
  ];
  const cmd = {
    operationKey: randomUUID(),
    sourceHash: source.source_hash,
    policyHash: source.policy,
    reviewHash: proof,
    reviewRef: 'native fixture',
    reason: 'Synthetic supplier rate',
    scope,
    changes,
  };
  await expect(
    stageStockCostRestatementDraft({ ...ctx, profileId: member }, cmd, {
      id: member,
      name: 'member',
    }),
  ).rejects.toThrow('forbidden');
  const draft = await stageStockCostRestatementDraft(ctx, cmd, actor);
  const coverage = {
    protocol: costReaderProtocol,
    releaseRef: 'b'.repeat(40),
    readers: [...requiredCostReaders].sort().map((id) => ({ id, proofSha256: proof })),
  };
  const coverageSha256 = createHash('sha256').update(JSON.stringify(coverage)).digest('hex');
  const activate = () =>
    activateStockCostRestatement(
      ctx,
      {
        draftId: draft.draftId,
        operationKey: randomUUID(),
        reviewedDraftSha256: proof,
        reviewedPayloadSha256: draft.payloadSha256,
        reviewedSourceSha256: source.source_hash,
        reviewedPolicySha256: source.policy,
        reviewedCoverageSha256: coverageSha256,
        coverage,
      },
      actor,
      syntheticStockDeploymentPin(coverage.releaseRef, coverageSha256),
    );

  const raw = () =>
    owner`select id::text, item_id, qty_delta,qty_after,value_delta,valuation_rate from stk_ledger where org_id=${org} order by id`;
  const unrelated = () =>
    owner`select item_id,qty,valuation_rate,updated_at::text from stk_bins where org_id=${org} and item_id in (${held},${other}) order by item_id`;
  const facet = () =>
    withOrgCore(ctx, (tx) => loadAuditStockFacet(tx, org, { ticketId, bookingId }, true));
  const asPosted = await raw();
  const heldAndOther = await unrelated();
  const legacyBinWrite = (role: 'service_role' | 'authenticated' = 'service_role') =>
    owner.begin(async (tx) => {
      await tx`select set_config('role', ${role},true)`;
      await tx`select set_config('app.current_org_id',${org},true)`;
      return tx`update public.stk_bins set valuation_rate=valuation_rate where org_id=${org} and item_id=${item} returning item_id`;
    });
  expect(await legacyBinWrite()).toHaveLength(1);
  expect(await legacyBinWrite('authenticated')).toHaveLength(1);
  const oldDirectBinWrite = () => owner`update public.stk_bins set valuation_rate=valuation_rate
    where org_id=${org} and item_id=${item} returning item_id`;
  expect(await oldDirectBinWrite()).toHaveLength(1);
  const posBefore = await facet();
  expect(posBefore.ledger).toHaveLength(1);
  expect(posBefore.accruals).toHaveLength(1);
  const period = { from: null, to: null, bucket: 'month' } as const;
  const finance = () =>
    Promise.all([
      financeSummary(ctx, period),
      revenueSeries(ctx, period, undefined, {}, { timezone: 'America/Lima' }),
    ]);
  const [financial, series] = await finance();
  expect(financial.totalCogs).toBe(20);
  expect(series[0].opCost).toBe(20);
  expect(await committedSpend(ctx)).toBe(20);
  expect(await readStockCostComparison(ctx, draft.draftId)).toBeNull();

  invalidate.mockClear();
  const active = await activate();
  expect(active).toMatchObject({
    state: 'activated',
    cacheInvalidated: false,
    cacheRefresh: 'pending_confirmation',
  });
  await expect(legacyBinWrite()).rejects.toMatchObject({ code: '55000' });
  await expect(legacyBinWrite('authenticated')).rejects.toMatchObject({ code: '55000' });
  await expect(oldDirectBinWrite()).rejects.toMatchObject({ code: '55000' });
  expect((await itemSupplyInfo(ctx)).get(item)?.lastRestockCost).toBe(10);
  expect(invalidate).toHaveBeenCalledWith([`${org}:finances`, `${org}:stock`]);
  expect(await raw()).toEqual(asPosted);
  expect(await unrelated()).toEqual(heldAndOther);
  expect(await facet()).toEqual(posBefore);
  const binTable = getBusinessKnowledgeDomain('stock').tables.find(
    (table) => table.table === 'stk_bins',
  );
  if (!binTable) throw new Error('missing stock export basis');
  const exported = await withOrgCore(ctx, (tx) =>
    tx.execute<{ payload: { item_id: string; valuation_rate: number } }>(
      sql.raw(businessTableQueryText(binTable)),
    ),
  );
  expect(exported.find((r) => r.payload.item_id === item)?.payload.valuation_rate).toBe(10);
  const [financialAfter, seriesAfter] = await finance();
  expect(financialAfter.totalCogs).toBe(20);
  expect(seriesAfter[0].opCost).toBe(20);
  expect(await committedSpend(ctx)).toBe(20);
  expect((await getEntry(ctx, original.id))?.lines[0].rate).toBe('10');
  expect(await readStockCostComparison(ctx, active.activationId)).toMatchObject({
    defaultBasis: 'as_posted',
    comparisonBasis: 'restated_operational',
    operationalCogs: [{ as_posted_cogs: '20', restated_operational_cogs: '40' }],
    receiptAndCountLines: [{ as_posted_rate: '10', restated_operational_rate: '20' }],
    costAccrualComparison: [
      { restated_operational_est_value: '40', restated_operational_realized_value: null },
    ],
  });
  expect((await getBins(ctx, { itemId: item }))[0]).toMatchObject({
    qty: '8',
    valuationRate: '10',
  });
  await rebuildBins(ctx, item);
  const liveBin = () => getBins(ctx, { itemId: item, basis: 'operational' });
  expect((await liveBin())[0]).toMatchObject({ qty: '8', valuationRate: '20' });
  async function checkCarry(
    warehouseId: string,
    qty: string,
    posted: string,
    operationalValue: string,
    notCarried: string,
  ) {
    const report = await readStockCostComparison(ctx, active.activationId);
    expect(report).toMatchObject({ asPostedBinBasis: 'quantity_times_posted_rate' });
    const plain = report?.currentBins.map((b) => ({
      ...b,
      as_posted_value: String(Number(b.as_posted_value)),
      restated_operational_value: String(Number(b.restated_operational_value)),
      ledger_value_not_carried: String(Number(b.ledger_value_not_carried)),
    }));
    expect(plain).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          warehouse_id: warehouseId,
          qty,
          as_posted_value: posted,
          restated_operational_value: operationalValue,
          ledger_value_not_carried: notCarried,
        }),
      ]),
    );
    const [shown] = await getBins(ctx, { itemId: item, warehouseId });
    expect(shown?.qty).toBe(qty);
    expect(Number(shown?.qty) * Number(shown?.valuationRate)).toBe(Number(posted));
  }
  await checkCarry(wh, '8', '80', '160', '0');
  const forward = await issue(1);
  const [newIssue] =
    await owner`select value_delta::text as value from stk_ledger where entry_id=${forward.id}`;
  expect(newIssue.value).toBe('-20');
  await checkCarry(wh, '7', '70', '140', '-10');
  await cancelEntry(ctx, withdrawn.id, actor);
  const amounts = await owner<
    { value: string }[]
  >`select value_delta::text as value from stk_ledger where entry_id=${withdrawn.id} order by id`;
  expect(amounts.map((l) => l.value)).toEqual(['-20', '40']);
  await rebuildBins(ctx, item);
  expect((await liveBin())[0]).toMatchObject({ qty: '9', valuationRate: '20' });
  await checkCarry(wh, '9', '90', '180', '10');
  const destination = randomUUID();
  await owner`insert into public.stk_warehouses (id,org_id,name) values (${destination},${org},'Other bin')`;
  const transfer = await createEntry(
    ctx,
    {
      type: 'transfer',
      lines: [{ itemId: item, qty: 2, fromWarehouseId: wh, toWarehouseId: destination }],
    },
    actor,
  );
  await submitEntry(ctx, transfer.id, actor);
  await checkCarry(wh, '7', '70', '140', '-10');
  await checkCarry(destination, '2', '20', '40', '20');
  const extra = await createEntry(
    ctx,
    { type: 'receipt', lines: [{ itemId: item, qty: 3, rate: 30, toWarehouseId: destination }] },
    actor,
  );
  await submitEntry(ctx, extra.id, actor);
  await checkCarry(destination, '5', '110', '130', '20');
  await cancelEntry(ctx, extra.id, actor);
  await checkCarry(destination, '2', '20', '40', '20');
  await cancelEntry(ctx, transfer.id, actor);
  await checkCarry(destination, '0', '0', '0', '0');
  await checkCarry(wh, '9', '90', '180', '10');
  expect(await unrelated()).toEqual(heldAndOther);
  const [grant] =
    await owner`select has_table_privilege('app_ledger','public.stk_ledger','update') as can_update`;
  expect(grant.can_update).toBe(false);
  const [audit] = await withOrgCore(ctx, (tx) =>
    tx.execute<{ n: number }>(sql`
    select count(*)::int as n from public.doc_audit_log where org_id=${org} and ref_id=${original.id}::uuid
    and changes @> '[{"field":"operationalCostRestatement"}]'::jsonb`),
  );
  expect(audit.n).toBe(1);
});
