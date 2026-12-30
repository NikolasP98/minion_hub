import { rejectSimulatedDelegation } from '$server/auth/effective-authority';
import { and, desc, eq, inArray, lt, ne, or, sql } from 'drizzle-orm';
import { withOrgCore } from '$server/db/with-org-core';
import { getCoreDb } from '$server/db/pg-client';
import type { CoreCtx } from '$server/auth/core-ctx';
import { finSources, finSyncJobs, type FinSyncJob } from '$server/db/pg-finance-schema';
import type { PullPage } from '$server/finance/connector';
import { lockFinanceImport, upsertInvoicesBatch } from './finance.service';

export const STALE_MS = 5 * 60_000; // 5min — wide enough that a slow page (per-page heartbeat) is never mistaken for a dead worker; cron still resumes truly-dead jobs
const ACTIVE = ['queued', 'running'];
const staleClause = sql`now() - interval '5 minutes'`;

export function getActiveJob(ctx: CoreCtx, provider: string): Promise<FinSyncJob | null> {
  return withOrgCore(ctx, async (tx) => {
    const [row] = await tx
      .select()
      .from(finSyncJobs)
      .where(
        and(
          eq(finSyncJobs.orgId, ctx.tenantId),
          eq(finSyncJobs.provider, provider),
          inArray(finSyncJobs.status, ACTIVE),
        ),
      )
      .orderBy(desc(finSyncJobs.createdAt))
      .limit(1);
    return row ?? null;
  });
}

export function getLatestJob(ctx: CoreCtx, provider: string): Promise<FinSyncJob | null> {
  return withOrgCore(ctx, async (tx) => {
    const [row] = await tx
      .select()
      .from(finSyncJobs)
      .where(and(eq(finSyncJobs.orgId, ctx.tenantId), eq(finSyncJobs.provider, provider)))
      .orderBy(desc(finSyncJobs.createdAt))
      .limit(1);
    return row ?? null;
  });
}

export function getJobById(ctx: CoreCtx, jobId: string): Promise<FinSyncJob | null> {
  return withOrgCore(ctx, async (tx) => {
    const [row] = await tx
      .select()
      .from(finSyncJobs)
      .where(and(eq(finSyncJobs.id, jobId), eq(finSyncJobs.orgId, ctx.tenantId)))
      .limit(1);
    return row ?? null;
  });
}

export async function enqueueJob(ctx: CoreCtx, provider: string): Promise<FinSyncJob> {
  rejectSimulatedDelegation();
  if (provider === 'susii') {
    return withOrgCore(ctx, async (tx) => {
      await lockFinanceImport(tx, ctx.tenantId);
      const source = and(eq(finSyncJobs.orgId, ctx.tenantId), eq(finSyncJobs.provider, provider));
      const [active] = await tx
        .select()
        .from(finSyncJobs)
        .where(and(source, inArray(finSyncJobs.status, ACTIVE)))
        .limit(1);
      if (active) return active;
      const [latest] = await tx
        .select()
        .from(finSyncJobs)
        .where(source)
        .orderBy(desc(finSyncJobs.createdAt), desc(finSyncJobs.id))
        .limit(1);
      const failed = latest?.status === 'failed' && latest.pageCursor ? latest : null;
      const [job] = await tx
        .insert(finSyncJobs)
        .values({
          orgId: ctx.tenantId,
          provider,
          status: 'queued',
          ...(failed && {
            startedAt: failed.startedAt,
            pageCursor: failed.pageCursor,
            processed: failed.processed,
            total: failed.total,
          }),
        })
        .returning();
      return job;
    });
  }
  const active = await getActiveJob(ctx, provider);
  if (active) return active;
  try {
    return await withOrgCore(ctx, async (tx) => {
      const [row] = await tx
        .insert(finSyncJobs)
        .values({ orgId: ctx.tenantId, provider, status: 'queued', processed: 0 })
        .returning();
      return row;
    });
  } catch (e) {
    // Lost a race against the partial-unique active-job index → an active job now exists; return it.
    if (e && typeof e === 'object' && 'code' in e && (e as { code?: string }).code === '23505') {
      const existing = await getActiveJob(ctx, provider);
      if (existing) return existing;
    }
    throw e;
  }
}

/** Flip queued→running, or re-claim a running job whose heartbeat is stale. */
export async function claimJob(ctx: CoreCtx, jobId: string): Promise<boolean> {
  return (await claimJobForAdvance(ctx, jobId)) !== null;
}

/** Give the worker the exact row version its atomic claim acquired. */
export function claimJobForAdvance(ctx: CoreCtx, jobId: string): Promise<FinSyncJob | null> {
  return withOrgCore(ctx, async (tx) => {
    const [job] = await tx
      .update(finSyncJobs)
      .set({
        status: 'running',
        startedAt: sql`coalesce(${finSyncJobs.startedAt}, now())`,
        heartbeatAt: sql`now()`,
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(finSyncJobs.id, jobId),
          eq(finSyncJobs.orgId, ctx.tenantId),
          or(
            eq(finSyncJobs.status, 'queued'),
            and(eq(finSyncJobs.status, 'running'), lt(finSyncJobs.heartbeatAt, staleClause)),
          ),
        ),
      )
      .returning();
    return job ?? null;
  });
}

export async function heartbeat(
  ctx: CoreCtx,
  jobId: string,
  patch: { processed: number; total?: number | null; pageCursor: string | null },
): Promise<void> {
  await withOrgCore(ctx, (tx) =>
    tx
      .update(finSyncJobs)
      .set({
        processed: patch.processed,
        ...(patch.total != null ? { total: patch.total } : {}),
        pageCursor: patch.pageCursor,
        heartbeatAt: sql`now()`,
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(finSyncJobs.id, jobId),
          eq(finSyncJobs.orgId, ctx.tenantId),
          or(ne(finSyncJobs.provider, 'susii'), eq(finSyncJobs.status, 'running')),
        ),
      ),
  );
}

export async function isCancelRequested(ctx: CoreCtx, jobId: string): Promise<boolean> {
  return withOrgCore(ctx, async (tx) => {
    const [row] = await tx
      .select({ cancelRequested: finSyncJobs.cancelRequested })
      .from(finSyncJobs)
      .where(and(eq(finSyncJobs.id, jobId), eq(finSyncJobs.orgId, ctx.tenantId)))
      .limit(1);
    return row?.cancelRequested === true;
  });
}

export async function requestCancel(ctx: CoreCtx, provider: string): Promise<void> {
  await withOrgCore(ctx, (tx) =>
    tx
      .update(finSyncJobs)
      .set({ cancelRequested: true, updatedAt: sql`now()` })
      .where(
        and(
          eq(finSyncJobs.orgId, ctx.tenantId),
          eq(finSyncJobs.provider, provider),
          inArray(finSyncJobs.status, ACTIVE),
        ),
      ),
  );
}

export async function finishJob(
  ctx: CoreCtx,
  jobId: string,
  status: 'succeeded' | 'failed' | 'cancelled',
  opts: { error?: string } = {},
): Promise<void> {
  await withOrgCore(ctx, (tx) =>
    tx
      .update(finSyncJobs)
      .set({
        status,
        error: opts.error ?? null,
        finishedAt: sql`now()`,
        heartbeatAt: sql`now()`,
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(finSyncJobs.id, jobId),
          eq(finSyncJobs.orgId, ctx.tenantId),
          or(ne(finSyncJobs.provider, 'susii'), eq(finSyncJobs.status, 'running')),
        ),
      ),
  );
}

type SusiiStep =
  | { page?: PullPage; total: number | null; productMap: Map<string, string>; watermark: string }
  | { error: string };

/** A Susii page, its progress and final status share one transaction. */
export function commitSusiiStep(ctx: CoreCtx, expected: FinSyncJob, step: SusiiStep) {
  return withOrgCore(ctx, async (tx) => {
    await lockFinanceImport(tx, ctx.tenantId);
    const where = and(
      eq(finSyncJobs.id, expected.id),
      eq(finSyncJobs.orgId, ctx.tenantId),
      eq(finSyncJobs.provider, 'susii'),
    );
    const [current] = await tx.select().from(finSyncJobs).where(where).for('update');
    if (
      current?.status !== 'running' ||
      current.pageCursor !== expected.pageCursor ||
      current.heartbeatAt?.getTime() !== expected.heartbeatAt?.getTime()
    )
      return null;

    const now = new Date();
    const status = current.cancelRequested
      ? 'cancelled'
      : 'error' in step
        ? 'failed'
        : step.page?.cursor
          ? 'running'
          : 'succeeded';
    const page = !current.cancelRequested && 'page' in step ? step.page : undefined;
    if ('page' in step && page) await upsertInvoicesBatch(ctx, page.invoices, step.productMap, tx);
    const [updated] = await tx
      .update(finSyncJobs)
      .set({
        status,
        updatedAt: now,
        heartbeatAt: now,
        ...(status !== 'running' ? { finishedAt: now } : {}),
        ...('error' in step && status === 'failed' ? { error: step.error } : {}),
        ...('total' in step && !current.cancelRequested ? { total: step.total } : {}),
        ...(page
          ? { pageCursor: page.cursor, processed: current.processed + page.invoices.length }
          : {}),
      })
      .where(where)
      .returning();

    if (status === 'succeeded' || status === 'failed') {
      await tx
        .update(finSources)
        .set({
          ...(status === 'succeeded' && 'watermark' in step ? { watermark: step.watermark } : {}),
          lastStatus: status === 'succeeded' ? 'success' : 'failed',
          lastSyncAt: now,
          updatedAt: now,
        })
        .where(and(eq(finSources.orgId, ctx.tenantId), eq(finSources.provider, 'susii')));
    }
    return updated;
  });
}

/**
 * Cross-org discovery for the cron tick: queued jobs + running jobs with a
 * stale heartbeat, across ALL orgs. Runs on the bare `postgres` (bypass-RLS)
 * connection BY DESIGN — it is not request-scoped to one tenant. The caller
 * then builds a per-org CoreCtx and does all real work through withOrgCore.
 */
export async function findResumableJobs(
  limit = 3,
): Promise<Array<{ jobId: string; orgId: string; provider: string }>> {
  const db = getCoreDb();
  const rows = await db
    .select({ jobId: finSyncJobs.id, orgId: finSyncJobs.orgId, provider: finSyncJobs.provider })
    .from(finSyncJobs)
    .where(
      or(
        eq(finSyncJobs.status, 'queued'),
        and(eq(finSyncJobs.status, 'running'), lt(finSyncJobs.heartbeatAt, staleClause)),
      ),
    )
    .orderBy(finSyncJobs.createdAt)
    .limit(limit);
  return rows;
}

/**
 * Cross-org list of enabled sources for a provider — the daily-cron entrypoint.
 * Bypass-RLS by design (not request-scoped); the caller builds a per-org CoreCtx.
 */
export async function listEnabledSources(
  provider?: string,
): Promise<Array<{ orgId: string; provider: string }>> {
  const db = getCoreDb();
  // No provider ⇒ every enabled source (the daily cron syncs them all — it was
  // hardcoded to 'susii', which silently exempted 'sunat-sire' from any
  // scheduled sync after the SUNAT cutover).
  return db
    .select({ orgId: finSources.orgId, provider: finSources.provider })
    .from(finSources)
    .where(
      provider
        ? and(eq(finSources.provider, provider), eq(finSources.enabled, true))
        : eq(finSources.enabled, true),
    );
}
