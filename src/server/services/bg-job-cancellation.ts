import { and, inArray, sql, type SQL } from 'drizzle-orm';
import type { CoreTx } from '$server/db/with-org-core';
import { bgJobs } from '$server/db/pg-schema/bg-jobs';

/** Retain history and fence the previous lease at the same time as cancellation. */
export async function cancelPendingJobsTx(
  tx: Pick<CoreTx, 'update'>,
  scope: SQL,
  reason?: string,
): Promise<void> {
  const now = Date.now();
  await tx
    .update(bgJobs)
    .set({
      status: 'cancelled',
      ...(reason === undefined ? {} : { error: reason }),
      finishedAt: now,
      updatedAt: now,
      nextAttemptAt: null,
      leaseUntil: null,
      leaseGeneration: sql`${bgJobs.leaseGeneration} + 1`,
    })
    .where(and(scope, inArray(bgJobs.status, ['queued', 'running'])));
}
