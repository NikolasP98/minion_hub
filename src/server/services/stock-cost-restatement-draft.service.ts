/** Internal draft writer. This module has no transport, activation or reader wiring. */
import { sql } from 'drizzle-orm';
import { SENSITIVE_FIELD_LEVEL } from '$lib/permissions';
import type { CoreCtx } from '$server/auth/core-ctx';
import { getOrgTransactionDb } from '$server/db/pg-client';
import { type CoreTx, withOrgCoreTransaction } from '$server/db/with-org-core';
import { recordAuditsInTx } from './activity.service';
import {
  resolveFreshCapabilitiesReadOnlyInTransaction,
  resolveFreshOperatorCapabilitiesForWriteInTransaction,
  type FreshCapabilitySnapshot,
} from './rbac.service';
import { recordLockFor } from './record-locks.service';
import { deriveStockCostReplay, verifyCompleteStockCostReplay } from './stock-cost-replay.logic';
import {
  assertStockModulesEnabledInTx,
  lockBinsInTx,
  lockStockWrite,
  type Actor,
} from './stock.service';
import {
  DraftError,
  type DraftBasis,
  type DraftCommand,
  type DraftScope,
  draftMode,
  stockCostSourceVersion,
  draftPayloadHash,
  refuseClosedPeriods,
  validateDraftCommand,
  verifyDraftBasis,
} from './stock-cost-restatement-draft.logic';

type Snapshot = { basis: DraftBasis; source_hash: string };
type DraftRow = { id: string; actor_id: string; payload_hash: string; mode: string };
type Receipt = { draftId: string; payloadSha256: string; state: 'draft_only'; replayed: boolean };

export function requireCostOwner(caps: FreshCapabilitySnapshot) {
  if (
    caps.membershipRole !== 'owner' ||
    !caps.capabilities.can('stock', 'manage') ||
    !caps.capabilities.can('finance', 'view') ||
    caps.capabilities.fieldLevel('finance') < SENSITIVE_FIELD_LEVEL
  )
    throw new DraftError('forbidden');
}

/**
 * Queued stock work is outside the capture. `pending` includes failed attempts waiting for a retry,
 * and `blocked` waits for a person; both can still move stock or add an estimate at the old rate.
 * TODO(handoff): voiding a sale leaves its `blocked` row in place, so an organization with one can never
 * pass this check. Finish that row when the sale is voided, or add an operator step. See minion-meta
 * proposals/2026-12-07-hub-audited-historical-stock-cost-restatement.md.
 */
async function refuseUnfinishedStockWork(tx: CoreTx, org: string) {
  const [unfinished] = await tx.execute(sql`
    select 1 from public.stock_work_intents
    where org_id=${org} and state in ('pending','blocked') limit 1`);
  if (unfinished) throw new DraftError('unfinished_stock_work');
}

export async function readCostSourceSnapshot(
  tx: CoreTx,
  org: string,
  scope: readonly DraftScope[],
): Promise<Snapshot> {
  const items = sql.join(
    scope.map((x) => sql`${x.itemId}::uuid`),
    sql`,`,
  );
  const receipts = sql.join(
    scope.map((x) => sql`${x.receiptId}::uuid`),
    sql`,`,
  );
  await refuseUnfinishedStockWork(tx, org);
  const [row] = await tx.execute<Snapshot>(sql`
    select * from public.stk_cost_draft_basis_v4(${org},array[${items}],array[${receipts}])`);
  if (row?.basis.version !== stockCostSourceVersion) throw new DraftError('stale_draft');
  return row;
}

export function costActorProfile(ctx: CoreCtx) {
  if (!ctx.profileId || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(ctx.profileId))
    throw new DraftError('forbidden');
  return ctx.profileId;
}

/** After the stock/authority gate, freeze evidence while preserving ordinary writer concurrency. */
export async function lockCostSourceWrites(tx: CoreTx, org: string) {
  await tx.execute(sql`
    select pg_advisory_xact_lock(hashtextextended('minion:stock-cost-source:v1:' || lower(${org}::text),0))`);
}

export async function readStockCostPolicyHashInTx(tx: CoreTx, org: string) {
  const [r] = await tx.execute<{ fingerprint: string | null }>(sql`
    select public.stk_cost_policy_fingerprint_v1(${org}) as fingerprint`);
  if (!r?.fingerprint) throw new DraftError('stale_draft');
  return r.fingerprint;
}

/** Turn away anyone but the owner before taking the organization's stock lock. */
function requireOwnerBeforeLocks(ctx: CoreCtx, profile: string) {
  return getOrgTransactionDb(ctx.db).transaction(async (rawTx) => {
    await rawTx.execute(sql`set transaction isolation level repeatable read read only`);
    return withOrgCoreTransaction(ctx, rawTx as unknown as CoreTx, async (tx) => {
      requireCostOwner(
        await resolveFreshCapabilitiesReadOnlyInTransaction(tx, ctx.tenantId, profile),
      );
    });
  });
}

/**
 * Preview for trusted tooling, under the same locks as stage and activation. READ COMMITTED on
 * purpose: a repeatable-read snapshot would predate the locks and could miss work queued while
 * waiting for them. The locks keep the statements consistent.
 */
export async function captureReviewedStockCostSource(ctx: CoreCtx, scope: readonly DraftScope[]) {
  const profile = costActorProfile(ctx);
  const org = ctx.tenantId;
  await requireOwnerBeforeLocks(ctx, profile);
  return getOrgTransactionDb(ctx.db).transaction((rawTx) =>
    withOrgCoreTransaction(ctx, rawTx as unknown as CoreTx, async (tx) => {
      await tx.execute(sql`set local lock_timeout = '1000ms'`);
      await tx.execute(sql`set local statement_timeout = '12000ms'`);
      await lockStockWrite(tx, ctx);
      requireCostOwner(
        await resolveFreshOperatorCapabilitiesForWriteInTransaction(tx, org, profile),
      );
      await tx.execute(sql`set transaction read only`);
      await lockCostSourceWrites(tx, org);
      const snapshot = await readCostSourceSnapshot(tx, org, scope);
      return {
        ...snapshot,
        policyHash: await readStockCostPolicyHashInTx(tx, org),
        expectedOperationalReplay: deriveStockCostReplay(scope, snapshot.basis),
      };
    }),
  );
}

/** Run only from trusted server-side review tooling. This is not an API handler.
 * TODO(handoff): reviewed owner-only transport must verify object versions and
 * exact bytes and must not accept client-supplied authority or evidence pins.
 * The reviewed bundle, including the replay result and independently verified
 * attachment hashes, must be supplied via an authenticated operator path.
 */
export async function stageStockCostRestatementDraft(
  ctx: CoreCtx,
  cmd: DraftCommand,
  actor: Actor,
): Promise<Receipt> {
  const profile = costActorProfile(ctx);
  if (actor.id !== profile) throw new DraftError('forbidden');
  validateDraftCommand(cmd);
  const org = ctx.tenantId;
  const payload = draftPayloadHash(org, profile, cmd);

  await requireOwnerBeforeLocks(ctx, profile);

  return getOrgTransactionDb(ctx.db).transaction((rawTx) =>
    withOrgCoreTransaction(ctx, rawTx as unknown as CoreTx, async (tx) => {
      await tx.execute(sql`set local lock_timeout = '1000ms'`);
      await tx.execute(sql`set local statement_timeout = '12000ms'`);
      const guard = await lockStockWrite(tx, ctx);
      requireCostOwner(
        await resolveFreshOperatorCapabilitiesForWriteInTransaction(tx, org, profile),
      );
      const [simulation] = await tx.execute<{ active: boolean }>(sql`
      select nullif(current_setting('app.simulation_role_key',true),'') is not null as active`);
      if (!simulation || simulation.active) throw new DraftError('forbidden');

      const [existing] = await tx.execute<DraftRow>(sql`
      select id, actor_id, payload_hash, proposal->>'mode' as mode from public.stk_cost_restatement_drafts
      where org_id=${org} and operation_key=${cmd.operationKey}::uuid`);
      if (existing) {
        if (
          existing.mode !== draftMode ||
          existing.actor_id !== profile ||
          existing.payload_hash !== payload
        )
          throw new DraftError('key_reuse');
        return {
          draftId: existing.id,
          payloadSha256: payload,
          state: 'draft_only',
          replayed: true,
        };
      }

      await assertStockModulesEnabledInTx(tx, ctx, guard, ['stock', 'finances']);
      await lockCostSourceWrites(tx, org);
      const first = await readCostSourceSnapshot(tx, org, cmd.scope);
      if (first.source_hash !== cmd.sourceHash) throw new DraftError('stale_draft');
      await lockBinsInTx(
        tx,
        ctx,
        guard,
        first.basis.bins.map((b) => ({ itemId: b.item_id, warehouseId: b.warehouse_id })),
      );
      const current = await readCostSourceSnapshot(tx, org, cmd.scope);
      if (current.source_hash !== cmd.sourceHash) throw new DraftError('stale_draft');
      if ((await readStockCostPolicyHashInTx(tx, org)) !== cmd.policyHash)
        throw new DraftError('stale_draft');
      const now = new Date();
      const replay = verifyCompleteStockCostReplay(cmd, current.basis);
      const months = verifyDraftBasis(cmd, current.basis, now, replay.dates);
      const closed = await tx.execute<{ period: string }>(sql`
      select period from public.pos_period_locks where org_id=${org}`);
      refuseClosedPeriods(
        months,
        closed.map((x) => x.period),
      );
      for (const r of cmd.scope) {
        const receipt = current.basis.entries.find((e) => e.id === r.receiptId);
        if (!receipt?.posted_at) throw new DraftError('stale_draft');
        const lock = await recordLockFor(
          tx,
          org,
          { type: 'stock_receipt', id: r.receiptId, postedAt: new Date(receipt.posted_at) },
          { now },
        );
        if (lock.rules.length || lock.locked) throw new DraftError('record_locked');
      }

      const proposal = JSON.stringify({
        mode: draftMode,
        months,
        scope: cmd.scope,
        changes: replay.changes,
      });
      const [draft] = await tx.execute<{ id: string }>(sql`
      insert into public.stk_cost_restatement_drafts
        (org_id,operation_key,actor_id,payload_hash,source_hash,policy_hash,review_hash,review_ref,reason,proposal)
      values (${org},${cmd.operationKey}::uuid,${profile}::uuid,${payload},${cmd.sourceHash},
        ${cmd.policyHash},${cmd.reviewHash},${cmd.reviewRef},${cmd.reason},${proposal}::jsonb)
      returning id`);
      if (!draft) throw new DraftError('stale_draft');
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
              field: 'costRestatementDraft',
              label: 'Borrador de revaluación de costos',
              old: null,
              new: draft.id,
            },
          ],
        })),
      );
      // This receipt is never treated as an activation or a release manifest.
      return { draftId: draft.id, payloadSha256: payload, state: 'draft_only', replayed: false };
    }),
  );
}
