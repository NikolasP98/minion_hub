/** Internal operator primitive. No HTTP activation handler is registered. */
import { sql } from 'drizzle-orm';
import type { CoreCtx } from '$server/auth/core-ctx';
import { getOrgTransactionDb } from '$server/db/pg-client';
import { type CoreTx, withOrgCoreTransaction } from '$server/db/with-org-core';
import { recordAuditsInTx } from './activity.service';
import { bustStockCostDomainCaches } from './finance.service';
import {
  resolveFreshCapabilitiesReadOnlyInTransaction,
  resolveFreshOperatorCapabilitiesForWriteInTransaction,
} from './rbac.service';
import { recordLockFor } from './record-locks.service';
import { verifyCompleteStockCostReplay } from './stock-cost-replay.logic';
import {
  assertStockModulesEnabledInTx,
  lockBinsInTx,
  lockStockWrite,
  type Actor,
} from './stock.service';
import {
  DraftError,
  draftMode,
  draftPayloadHash,
  refuseClosedPeriods,
  validateDraftCommand,
  verifyDraftBasis,
  type DraftChange,
  type DraftCommand,
  type DraftScope,
  type DraftBasis,
} from './stock-cost-restatement-draft.logic';
import {
  costActorProfile,
  lockCostSourceWrites,
  readCostSourceSnapshot,
  readStockCostPolicyHashInTx,
  requireCostOwner,
} from './stock-cost-restatement-draft.service';
import {
  activationIntentHash,
  assertCostReaderCoverage,
  type CostActivationIntent,
  type DeployedCostReaderPin,
  type ReaderCoverage,
} from './stock-cost-activation.contract';

export type ActivateStockCost = CostActivationIntent & { coverage: ReaderCoverage };

type DraftRow = {
  id: string;
  actor_id: string;
  operation_key: string;
  source_hash: string;
  policy_hash: string;
  payload_hash: string;
  review_hash: string;
  review_ref: string;
  reason: string;
  proposal: { mode: string; scope: DraftScope[]; changes: DraftChange[] };
};
export { readStockCostPolicyHashInTx } from './stock-cost-restatement-draft.service';

function changeItem(ch: DraftChange, basis: DraftBasis) {
  if (ch.kind === 'ledger') return basis.ledger.find((l) => l.id === ch.key)?.item_id;
  if (ch.kind === 'line') return basis.lines.find((l) => l.id === ch.key)?.item_id;
  if (ch.kind === 'accrual') return basis.accruals.find((a) => a.id === ch.key)?.item_id;
  return basis.bins.find((b) => `${b.item_id}:${b.warehouse_id}` === ch.key)?.item_id;
}

async function reconcileCostBinsInTx(tx: CoreTx, org: string, activeId: string) {
  // Exact quantity and rate agreement. The monetary bound applies only to
  // accumulated numeric drift, using Hub's pre-existing one-cent gap threshold.
  const [drift] = await tx.execute<{ bad: boolean }>(sql`
    with scoped as (
      select item_id from stk_cost_active_items where org_id=${org} and activation_id=${activeId}::uuid
    ), latest as (
      select distinct on (l.item_id,l.warehouse_id) l.item_id,l.warehouse_id,l.qty_after,l.valuation_rate,l.as_posted_valuation_rate,
        sum(l.value_delta) over (partition by l.item_id,l.warehouse_id) as carried
      from stk_cost_ledger_v1 l join scoped s on s.item_id=l.item_id
      where l.org_id=${org} order by l.item_id,l.warehouse_id,l.id desc
    ), bins as (
      select b.* from stk_bins b join scoped s on s.item_id=b.item_id where b.org_id=${org}
    )
    select exists (
      select from latest l full join bins b using(item_id,warehouse_id)
      left join stk_cost_value_overlays o
        on o.org_id=${org} and o.kind='bin' and o.activation_id=${activeId}::uuid
        and o.source_key=b.item_id::text||':'||b.warehouse_id::text
      where b.qty is null or l.qty_after is null or b.qty is distinct from l.qty_after
        or l.as_posted_valuation_rate is distinct from b.valuation_rate
        or l.valuation_rate is distinct from coalesce((o.after_values->>0)::numeric,b.valuation_rate)
        or abs(l.carried - l.qty_after*l.valuation_rate)>0.01
    ) as bad`);
  if (!drift || drift.bad) throw new DraftError('cost_conflict');
  return tx.execute<{ item_id: string }>(sql`
    update stk_bins b set valuation_rate=(o.after_values->>0)::numeric,updated_at=clock_timestamp()
    from stk_cost_value_overlays o where b.org_id=${org} and o.org_id=b.org_id
      and o.item_id=b.item_id and o.activation_id=${activeId}::uuid and o.kind='bin'
      and o.source_key=b.item_id::text||':'||b.warehouse_id::text
      and b.valuation_rate::text=o.before_values->>0
    returning b.item_id`);
}

async function checkReceiptRates(tx: CoreTx, org: string, scope: readonly DraftScope[]) {
  const [row] = await tx.execute<{ n: number }>(sql`
    select count(*)::int as n from jsonb_to_recordset(${JSON.stringify(scope)}::jsonb)
      as s("itemId" uuid,"receiptId" uuid,"approvedRate" numeric)
    join stk_cost_ledger_v1 l on l.org_id=${org} and l.item_id=s."itemId" and l.entry_id=s."receiptId"
      and l.qty_delta>0 and l.value_delta=l.qty_delta*s."approvedRate"`);
  if (row?.n !== scope.length) throw new DraftError('cost_conflict');
}

/** The caller is trusted, reviewed release tooling, not a request body.
 * Reader evidence binds a release manifest provided by Home. It cannot prove
 * deployed processes by itself, so no public activation transport is exposed.
 */
// TODO(handoff): Home must bind an authenticated transport, independently reviewed release pin and versioned
// evidence retrieval before production use. See minion-meta proposals/2026-12-07-hub-audited-historical-stock-cost-restatement.md.
export async function activateStockCostRestatement(
  ctx: CoreCtx,
  req: ActivateStockCost,
  actor: Actor,
  deployed?: DeployedCostReaderPin,
) {
  const profile = costActorProfile(ctx);
  if (actor.id !== profile) throw new DraftError('forbidden');
  const org = ctx.tenantId;
  const intent = activationIntentHash(org, profile, req);
  const coverage = assertCostReaderCoverage(req.coverage, req.reviewedCoverageSha256, deployed);
  const db = getOrgTransactionDb(ctx.db);
  await db.transaction(async (tx) => {
    await tx.execute(sql`set transaction isolation level repeatable read read only`);
    return withOrgCoreTransaction(ctx, tx as unknown as CoreTx, async (scoped) => {
      requireCostOwner(await resolveFreshCapabilitiesReadOnlyInTransaction(scoped, org, profile));
    });
  });

  // Own the transaction (do not join an ambient tx): invalidate only after commit.
  const result = await db.transaction((rawTx) =>
    withOrgCoreTransaction(ctx, rawTx as unknown as CoreTx, async (tx) => {
      await tx.execute(sql`set local lock_timeout = '1000ms'`);
      await tx.execute(sql`set local statement_timeout = '15000ms'`);
      const guard = await lockStockWrite(tx, ctx);
      requireCostOwner(
        await resolveFreshOperatorCapabilitiesForWriteInTransaction(tx, org, profile),
      );
      const [r] = await tx.execute<{ active: boolean }>(
        sql`select nullif(current_setting('app.simulation_role_key',true),'') is not null as active`,
      );
      if (!r || r.active) throw new DraftError('forbidden');

      const [prior] = await tx.execute<{ id: string; intent_hash: string }>(sql`
      select id,intent_hash from stk_cost_activations where org_id=${org} and operation_key=${req.operationKey}::uuid`);
      if (prior) {
        if (prior.intent_hash !== intent) throw new DraftError('key_reuse');
        return { activationId: prior.id, state: 'activated' as const, replayed: true };
      }
      const [draft] = await tx.execute<DraftRow>(sql`
      select * from stk_cost_restatement_drafts where org_id=${org} and id=${req.draftId}::uuid`);
      if (
        !draft ||
        draft.actor_id !== profile ||
        draft.source_hash !== req.reviewedSourceSha256 ||
        draft.policy_hash !== req.reviewedPolicySha256 ||
        draft.review_hash !== req.reviewedDraftSha256 ||
        draft.payload_hash !== req.reviewedPayloadSha256 ||
        draft.proposal.mode !== draftMode
      )
        throw new DraftError('stale_draft');

      const cmd: DraftCommand = {
        operationKey: draft.operation_key,
        sourceHash: draft.source_hash,
        policyHash: draft.policy_hash,
        reviewHash: draft.review_hash,
        reviewRef: draft.review_ref,
        reason: draft.reason,
        scope: draft.proposal.scope,
        changes: draft.proposal.changes,
      };
      validateDraftCommand(cmd);
      if (draftPayloadHash(org, profile, cmd) !== draft.payload_hash)
        throw new DraftError('stale_draft');

      await assertStockModulesEnabledInTx(tx, ctx, guard, ['stock', 'finances']);
      await lockCostSourceWrites(tx, org);
      const candidate = await readCostSourceSnapshot(tx, org, cmd.scope);
      if (candidate.source_hash !== req.reviewedSourceSha256) throw new DraftError('stale_draft');
      await lockBinsInTx(
        tx,
        ctx,
        guard,
        candidate.basis.bins.map((b) => ({ itemId: b.item_id, warehouseId: b.warehouse_id })),
      );
      const source = await readCostSourceSnapshot(tx, org, cmd.scope);
      if (source.source_hash !== req.reviewedSourceSha256) throw new DraftError('stale_draft');

      const now = new Date();
      // TODO(handoff): prove activation-only roster rejection and rollback on PG17.6.
      // See minion-meta proposals/2026-12-07-hub-audited-historical-stock-cost-restatement.md.
      const replay = verifyCompleteStockCostReplay(cmd, source.basis);
      const months = verifyDraftBasis(cmd, source.basis, now, replay.dates);
      const periods = await tx.execute<{ period: string }>(
        sql`select period from pos_period_locks where org_id=${org}`,
      );
      refuseClosedPeriods(
        months,
        periods.map((p) => p.period),
      );
      for (const s of cmd.scope) {
        const receipt = source.basis.entries.find((e) => e.id === s.receiptId);
        if (!receipt?.posted_at) throw new DraftError('stale_draft');
        const lock = await recordLockFor(
          tx,
          org,
          {
            type: 'stock_receipt',
            id: s.receiptId,
            postedAt: new Date(receipt.posted_at),
          },
          { now },
        );
        if (lock.rules.length || lock.locked) throw new DraftError('record_locked');
      }
      if ((await readStockCostPolicyHashInTx(tx, org)) !== draft.policy_hash)
        throw new DraftError('stale_draft');

      const items = cmd.scope.map((s) => s.itemId);
      const itemsSql = sql.join(
        items.map((id) => sql`${id}::uuid`),
        sql`,`,
      );
      const [overlap] = await tx.execute(sql`
      select item_id from stk_cost_active_items where org_id=${org} and item_id in (${itemsSql}) limit 1`);
      if (overlap) throw new DraftError('cost_conflict');

      assertCostReaderCoverage(req.coverage, req.reviewedCoverageSha256, deployed);
      const [written] = await tx.execute<{ id: string }>(sql`
      insert into stk_cost_activations(org_id,draft_id,operation_key,actor_id,source_hash,policy_hash,
        accounting_timezone,checked_periods,intent_hash,reader_evidence)
      values(${org},${draft.id}::uuid,${req.operationKey}::uuid,${profile}::uuid,${source.source_hash},
        ${req.reviewedPolicySha256},${source.basis.timezone},array[${sql.join(
          months.map((p) => sql`${p}::text`),
          sql`,`,
        )}],
        ${intent},${JSON.stringify(coverage)}::jsonb)
      returning id`);
      if (!written) throw new DraftError('cost_conflict');
      await tx.execute(sql`
      insert into stk_cost_active_items(org_id,activation_id,item_id)
      select ${org},${written.id}::uuid,unnest(array[${itemsSql}])`);
      const overlays = replay.changes.map((ch) => {
        const itemId = changeItem(ch, source.basis);
        if (!itemId || !items.includes(itemId)) throw new DraftError('stale_draft');
        return {
          item_id: itemId,
          kind: ch.kind,
          source_key: ch.key,
          before_values: ch.before,
          after_values: ch.after,
        };
      });
      await tx.execute(sql`
      insert into stk_cost_value_overlays(org_id,activation_id,item_id,kind,source_key,before_values,after_values)
      select ${org},${written.id}::uuid,o.* from jsonb_to_recordset(${JSON.stringify(overlays)}::jsonb)
      as o(item_id uuid,kind text,source_key text,before_values jsonb,after_values jsonb)`);

      await checkReceiptRates(tx, org, cmd.scope);
      const rebased = await reconcileCostBinsInTx(tx, org, written.id);
      if (rebased.length !== overlays.filter((o) => o.kind === 'bin').length)
        throw new DraftError('stale_draft');

      await recordAuditsInTx(
        tx,
        ctx,
        cmd.scope.map((s) => ({
          refType: 'stk_entry',
          refId: s.receiptId,
          op: 'workflow',
          actor,
          changes: [
            {
              field: 'operationalCostRestatement',
              label: 'Revaluación operativa de costos',
              old: null,
              new: written.id,
            },
          ],
        })),
      );
      // Run the deferred roster check while the tenant role and actor GUC are active.
      await tx.execute(sql`set constraints public.stk_cost_activation_complete immediate`);
      return { activationId: written.id, state: 'activated' as const, replayed: false };
    }),
  );
  // An invalidation failure does not undo a committed activation. Repeating
  // the same operation with a current matching pin only returns the existing event and retries invalidation.
  // For pure recovery, use the distinct readCommittedStockCostActivation contract.
  try {
    await bustStockCostDomainCaches(ctx);
  } catch (e) {
    console.error('[stock-cost] valuation cache flush failed after commit', e);
  }
  // The installed cache API swallows backend and peer failures. Its completion
  // never acknowledges eviction. The committed activation is the authoritative
  // epoch, and repeating the same key still retries this optimization.
  return {
    ...result,
    cacheInvalidated: false as const,
    cacheRefresh: 'pending_confirmation' as const,
  };
}
