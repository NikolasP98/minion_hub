/** Internal read-only receipt recovery. No HTTP route or effect retry. */
import { sql } from 'drizzle-orm';
import type { CoreCtx } from '$server/auth/core-ctx';
import { getOrgTransactionDb } from '$server/db/pg-client';
import { type CoreTx, withOrgCoreTransaction } from '$server/db/with-org-core';
import { resolveFreshCapabilitiesReadOnlyInTransaction } from './rbac.service';
import {
  activationIntentHash,
  committedCostActivationReceipt,
  type CostActivationIntent,
  type StoredCostActivation,
} from './stock-cost-activation.contract';
import { DraftError } from './stock-cost-restatement-draft.logic';
import { costActorProfile, requireCostOwner } from './stock-cost-restatement-draft.service';

/**
 * Caller must supply the CoreCtx derived from the current authenticated real
 * owner session, never request fields or a gateway/job credential. Readback
 * intentionally takes no release pin, never starts a write and never retries
 * cache invalidation. Null is not evidence that an in-flight operation failed.
 * TODO(handoff): bind the actual authenticated owner session/challenge upstream
 * and test expired-pin recovery and denied identities through that transport.
 * See minion-meta proposals/2026-12-07-hub-audited-historical-stock-cost-restatement.md.
 */
export function readCommittedStockCostActivation(ctx: CoreCtx, req: CostActivationIntent) {
  const profile = costActorProfile(ctx);
  const org = ctx.tenantId;
  const intent = activationIntentHash(org, profile, req);
  const operationKey = req.operationKey;
  return getOrgTransactionDb(ctx.db).transaction(async (rawTx) => {
    await rawTx.execute(sql`set transaction isolation level repeatable read read only`);
    return withOrgCoreTransaction(ctx, rawTx as unknown as CoreTx, async (tx) => {
      await tx.execute(sql`set local statement_timeout='5000ms'`);
      const [simulation] = await tx.execute<{ active: boolean }>(sql`
        select nullif(current_setting('app.simulation_role_key',true),'') is not null as active`);
      if (!simulation || simulation.active) throw new DraftError('forbidden');
      requireCostOwner(await resolveFreshCapabilitiesReadOnlyInTransaction(tx, org, profile));
      const [prior] = await tx.execute<StoredCostActivation>(sql`
        select a.id,a.intent_hash,
          to_char(a.activated_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as activated_at_utc
        from public.stk_cost_activations a
        where a.org_id=${org} and a.actor_id=${profile}::uuid and a.operation_key=${operationKey}::uuid`);
      return committedCostActivationReceipt(prior, intent, operationKey);
    });
  });
}
