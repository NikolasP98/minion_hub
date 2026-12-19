import { sql } from 'drizzle-orm';
import type { CoreCtx } from '$server/auth/core-ctx';
import { getOrgTransactionDb } from '$server/db/pg-client';
import { applyOrgTxScope, withOrgCore, type CoreTx } from '$server/db/with-org-core';
import { pgErrorCode } from './meta-sync-jobs.service';

export type InstagramPolicy =
  | { mode: 'legacy' }
  | { mode: 'unqualified' }
  | { mode: 'qualified'; enabled: boolean; revision: number };

export type InstagramRuntime = Readonly<{
  cohort: ReadonlySet<string>;
  hubArtifact: string;
  workerArtifact: string;
  localArtifact: string;
  role: 'hub' | 'worker';
}>;

type PolicyRow = {
  enabled: boolean;
  revision: number;
  hub_artifact: string;
  worker_artifact: string;
  qualified: boolean;
};

function decide(
  orgId: string,
  row: PolicyRow | undefined,
  runtime: InstagramRuntime | null,
): InstagramPolicy {
  const listed = runtime?.cohort.has(orgId) ?? false;
  if (!row && !listed) return { mode: 'legacy' };
  if (
    !row?.qualified ||
    !runtime ||
    !listed ||
    runtime.cohort.size !== 2 ||
    row.hub_artifact !== runtime.hubArtifact ||
    row.worker_artifact !== runtime.workerArtifact ||
    runtime.localArtifact !== (runtime.role === 'hub' ? row.hub_artifact : row.worker_artifact)
  ) {
    return { mode: 'unqualified' };
  }
  return { mode: 'qualified', enabled: row.enabled, revision: row.revision };
}

async function loadPolicy(
  tx: CoreTx,
  orgId: string,
  lock: boolean,
): Promise<PolicyRow | undefined> {
  const [row] = await tx.execute<PolicyRow>(sql`
    select enabled, revision, hub_artifact, worker_artifact, clock_timestamp() < qualified_until as qualified
    from public.hub_instagram_preferences
    where org_id = ${orgId}
    ${lock ? sql`for update` : sql``}
  `);
  return row;
}

export async function readInstagramPolicy(
  ctx: CoreCtx,
  runtime: InstagramRuntime | null,
): Promise<InstagramPolicy> {
  try {
    return await withOrgCore(ctx, async (tx) =>
      decide(ctx.tenantId, await loadPolicy(tx, ctx.tenantId, false), runtime),
    );
  } catch (error) {
    // A database without the additive table cannot contain an enrolled row.
    // A configured cohort still fails closed if a migration was missed.
    const configured = (process.env.HUB_INSTAGRAM_QA_COHORT ?? '').split(',');
    if (
      pgErrorCode(error) === '42P01' &&
      !configured.includes(ctx.tenantId) &&
      !runtime?.cohort.has(ctx.tenantId)
    ) {
      return { mode: 'legacy' };
    }
    return { mode: 'unqualified' };
  }
}

export function withLockedInstagramPolicy<T>(
  ctx: CoreCtx,
  runtime: InstagramRuntime | null,
  run: (tx: CoreTx, policy: InstagramPolicy) => Promise<T>,
): Promise<T> {
  // Keep the lock in a dedicated transaction, outside the app's ambient load group.
  return getOrgTransactionDb(ctx.db).transaction(async (tx) => {
    await applyOrgTxScope(tx, ctx.tenantId, ctx.profileId ?? null);
    await tx.execute(sql`select set_config('lock_timeout', '150ms', true),
      set_config('statement_timeout', '400ms', true),
      set_config('idle_in_transaction_session_timeout', '500ms', true)`);
    const row = await loadPolicy(tx, ctx.tenantId, true);
    return run(tx, decide(ctx.tenantId, row, runtime));
  });
}

export type InstagramPreferenceWrite =
  { status: 'unavailable' | 'conflict' } | { status: 'changed' | 'unchanged'; revision: number };

export async function updateInstagramPreference(
  ctx: CoreCtx,
  runtime: InstagramRuntime | null,
  expectedRevision: number,
  enabled: boolean,
): Promise<InstagramPreferenceWrite> {
  return withLockedInstagramPolicy(ctx, runtime, async (tx, policy) => {
    if (policy.mode !== 'qualified') return { status: 'unavailable' };
    if (policy.revision !== expectedRevision) return { status: 'conflict' };
    if (policy.enabled === enabled) return { status: 'unchanged', revision: policy.revision };
    const [saved] = await tx.execute<{ revision: number }>(sql`
      update public.hub_instagram_preferences
      set enabled = ${enabled}, revision = revision + 1, updated_at = clock_timestamp()
      where org_id = ${ctx.tenantId} and revision = ${expectedRevision}
      returning revision
    `);
    return saved ? { status: 'changed', revision: saved.revision } : { status: 'conflict' };
  });
}

/** Effects require On. An Off projection may also guard its remaining data. */
export type InstagramAdmission = Readonly<{ orgId: string; revision: number; enabled?: boolean }>;

/** Call at an accepting transport. Readiness and preparation belong before the lock. */
export async function handoffInstagram(
  ctx: CoreCtx,
  runtime: InstagramRuntime | null,
  admission: InstagramAdmission,
  stillCurrent: (tx: CoreTx) => Promise<boolean>,
  acceptImmediately: () => boolean,
): Promise<boolean> {
  if (admission.orgId !== ctx.tenantId) return false;
  // Once transport accepted it, a lost commit acknowledgement cannot make a retry safe.
  let accepted = false;
  try {
    await withLockedInstagramPolicy(ctx, runtime, async (tx, policy) => {
      if (
        policy.mode !== 'qualified' ||
        policy.enabled !== (admission.enabled ?? true) ||
        policy.revision !== admission.revision
      ) {
        return;
      }
      if (await stillCurrent(tx)) accepted = acceptImmediately();
    });
  } catch {
    return accepted;
  }
  return accepted;
}
