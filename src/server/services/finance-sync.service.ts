import type { CoreCtx } from '$server/auth/core-ctx';
import { retryOnPoolDrop } from '$server/db/pg-client';
import { getConnector, type FinanceConnector, type PullOpts } from '$server/finance/connector';
import type { FinSyncJob } from '$server/db/pg-finance-schema';
import '$server/finance/connectors/susii-connector'; // self-registers the 'susii' connector
import { SusiiPagingError, SusiiResponseError } from '$server/finance/connectors/susii-client';
import { isSusiiEnabled } from './finance-availability';
import '$server/finance/connectors/sunat-sire-connector'; // self-registers the 'sunat-sire' connector
import {
  getSource,
  upsertInvoicesBatch,
  loadProductMap,
  bustFinanceCache,
  setSourceSync,
} from './finance.service';
import { decryptCreds } from './finance-secrets';
import { overlapSince, nowIso } from './finance-sync.helpers';
import {
  claimJobForAdvance,
  getJobById,
  heartbeat,
  isCancelRequested,
  finishJob,
  enqueueJob,
  commitSusiiStep,
} from './finance-sync-jobs.service';
import { reconcileParties } from './party.service';
import { reconcileOrdersToInvoices } from './sales.service';

/**
 * Advance one sync job by pulling pages until the source is drained, the time
 * budget is spent, or cancel is requested. Resumable: persists the page cursor
 * after every page, so a later call (manual re-trigger or cron tick) continues
 * from where this one stopped. budgetMs = Infinity runs to completion.
 */
export async function advanceJob(
  ctx: CoreCtx,
  jobId: string,
  opts: { budgetMs: number; recentWindowMs?: number },
): Promise<void> {
  const job = await claimJobForAdvance(ctx, jobId);
  if (!job) return; // already actively running elsewhere, or terminal
  const provider = job.provider;

  if (provider === 'susii' && !(await isSusiiEnabled(ctx))) {
    await commitSusiiStep(ctx, job, { error: 'Susii is off.' });
    return;
  }
  const source = await getSource(ctx, provider);
  if (!source || !source.enabled) {
    await finishJob(ctx, jobId, 'failed', { error: 'source disabled or missing' });
    return;
  }
  const connector = getConnector(provider);
  if (!connector) {
    await finishJob(ctx, jobId, 'failed', {
      error: `no connector registered for provider ${provider}`,
    });
    return;
  }
  const refs = (source.secretRefs ?? {}) as Record<string, unknown>;
  if (provider === 'susii') {
    await advanceSusiiJob(ctx, job, source, connector, opts.budgetMs);
    return;
  }
  if (!refs.ciphertext || !refs.iv) {
    await setSourceSync(ctx, provider, { watermark: source.watermark ?? '', status: 'failed' });
    await finishJob(ctx, jobId, 'failed', { error: 'no credentials configured' });
    return;
  }
  const creds = decryptCreds(String(refs.ciphertext), String(refs.iv));
  const secrets: Record<string, string> = { username: creds.username, password: creds.password };
  if (creds.clientSecret) secrets.clientSecret = creds.clientSecret;
  const config = (source.config ?? {}) as Record<string, unknown>;
  // Manual sync (no window): watermark-based `since` — an empty watermark means a
  // full history sweep. That stays a deliberate, human-triggered action.
  //
  // Daily cron (recentWindowMs): `since` is the NEWER of (now - window) and the
  // watermark, making the window a HARD ceiling on how much the nightly run pulls.
  //   · healthy watermark (hours old) → syncs only those hours: the cheap path
  //   · stale watermark (post-outage) → clamps to the window instead of sweeping
  //     back to the watermark, which is what made a "bounded" nightly able to
  //     drag in months of history and hog the box.
  // Taking the OLDER of the two (the previous behaviour) contradicted this
  // function's own "never does a full history sweep" contract.
  //
  // The trade is explicit: clamping SKIPS the range between the watermark and the
  // window, so it is logged loudly rather than silently swallowed — recover with a
  // manual sync from /finances/settings. On resume the persisted cursor drives
  // paging, so this only sets the first-page `since`.
  const wmSince = overlapSince(source.watermark);
  const windowSince =
    opts.recentWindowMs != null
      ? new Date(Date.now() - opts.recentWindowMs).toISOString()
      : undefined;
  let since = wmSince;
  if (windowSince != null) {
    since = wmSince && wmSince > windowSince ? wmSince : windowSince;
    if (wmSince && wmSince < windowSince) {
      console.warn(
        `[finance-sync] ${provider} org=${ctx.tenantId}: watermark ${wmSince} is older than the ` +
          `${Math.round(opts.recentWindowMs! / 86_400_000)}d window — clamping to ${windowSince}. ` +
          `The range ${wmSince} → ${windowSince} is NOT covered by this run; run a manual sync to backfill it.`,
      );
    }
  }
  // Watermark target = when THIS backfill began (advance-only; overlapSince covers the edge).
  const watermarkTarget = job.startedAt ? new Date(job.startedAt).toISOString() : nowIso();

  let processed = job.processed;
  let total = job.total;
  let cursor: string | null = job.pageCursor ?? null;
  const deadline = Date.now() + opts.budgetMs;

  // Seed the % baseline once.
  if (total == null && connector.count) {
    total = await connector.count({ config, secrets, since }).catch(() => null);
    if (total != null) await heartbeat(ctx, jobId, { processed, total, pageCursor: cursor });
  }

  const productMap = await loadProductMap(ctx);

  try {
    for await (const page of connector.pullPages({ config, secrets, since, cursor })) {
      // Each per-page DB op survives ONE transient pooler drop (CONNECTION_CLOSED):
      // ~114 round-trips over a full sync, any one of which was previously fatal.
      // All three are idempotent/atomic, so a retry is safe. ponytail: hot-loop
      // only — a rarer drop on setup/finish self-heals via the cron stale-resume.
      if (await retryOnPoolDrop(() => isCancelRequested(ctx, jobId))) {
        await finishJob(ctx, jobId, 'cancelled');
        return;
      }
      try {
        await retryOnPoolDrop(() => upsertInvoicesBatch(ctx, page.invoices, productMap)); // one tx for the whole page (atomic)
        processed += page.invoices.length;
      } catch (e) {
        throw e instanceof Error ? e : new Error('batch upsert failed'); // page tx rolled back; cursor preserved
      }
      // A page is already committed even if heartbeat fails or this invocation
      // yields. Publish its cache invalidation before either boundary.
      await bustFinanceCache(ctx);
      cursor = page.cursor;
      await retryOnPoolDrop(() => heartbeat(ctx, jobId, { processed, total, pageCursor: cursor }));
      if (cursor == null) {
        await setSourceSync(ctx, provider, { watermark: watermarkTarget, status: 'success' });
        await finishJob(ctx, jobId, 'succeeded');
        return;
      }
      if (Date.now() > deadline) return;
    }
    await setSourceSync(ctx, provider, { watermark: watermarkTarget, status: 'success' });
    await finishJob(ctx, jobId, 'succeeded');
    await bustFinanceCache(ctx);
  } catch (e) {
    await setSourceSync(ctx, provider, { watermark: source.watermark ?? '', status: 'failed' });
    await finishJob(ctx, jobId, 'failed', {
      error: e instanceof Error ? e.message : 'sync failed',
    });
  }
}

async function advanceSusiiJob(
  ctx: CoreCtx,
  job: FinSyncJob,
  source: NonNullable<Awaited<ReturnType<typeof getSource>>>,
  connector: FinanceConnector,
  budgetMs: number,
) {
  const deadline = Date.now() + budgetMs;
  let expected = job;
  const watermark = job.startedAt?.toISOString() ?? nowIso();
  try {
    const refs = source.secretRefs as Record<string, unknown> | null;
    if (!refs?.ciphertext || !refs.iv) throw new Error('no credentials configured');
    const { username, password } = decryptCreds(String(refs.ciphertext), String(refs.iv));
    const pull: PullOpts = {
      config: source.config as Record<string, unknown>,
      secrets: { username, password },
      since: overlapSince(source.watermark),
    };
    const total = expected.total ?? (await connector.count?.(pull).catch(() => null)) ?? null;
    const productMap = await loadProductMap(ctx);
    for await (const page of connector.pullPages({ ...pull, cursor: expected.pageCursor })) {
      const current = await retryOnPoolDrop(() =>
        commitSusiiStep(ctx, expected, {
          page,
          total,
          productMap,
          watermark,
        }),
      );
      if (!current || current.status === 'cancelled') return;
      expected = current;
      if (current.status === 'succeeded') {
        await reconcileSusiiCustomers(ctx);
        await bustFinanceCache(ctx);
        return;
      }
      await bustFinanceCache(ctx);
      if (Date.now() > deadline) return;
    }
    const final = await commitSusiiStep(ctx, expected, { total, productMap, watermark });
    if (final?.status === 'succeeded') {
      await reconcileSusiiCustomers(ctx);
      await bustFinanceCache(ctx);
    }
  } catch (error) {
    const knownError = error instanceof SusiiResponseError || error instanceof SusiiPagingError;
    if (!knownError) {
      console.error('[finance-sync] Susii import failed', {
        type: error instanceof Error ? error.constructor.name : typeof error,
      });
    }
    await commitSusiiStep(ctx, expected, {
      error: knownError ? error.message : 'Susii import failed.',
    });
  }
}

async function reconcileSusiiCustomers(ctx: CoreCtx): Promise<void> {
  try {
    await reconcileParties(ctx);
  } catch (error) {
    console.error('[finance-sync] customer reconciliation failed', ctx.tenantId, error);
  }
}

/** Convenience: enqueue + run to completion in-process, returning a summary. */
export async function syncSource(ctx: CoreCtx, provider: string) {
  const job = await enqueueJob(ctx, provider);
  await advanceJob(ctx, job.id, { budgetMs: Number.POSITIVE_INFINITY });
  const final = await getJobById(ctx, job.id);
  const status = final?.status === 'succeeded' ? 'success' : (final?.status ?? 'failed');
  // Link freshly-synced fin_clients to the shared party spine (idempotent).
  // ponytail: cron-resumed advanceJob() doesn't reconcile — the next harvest or
  // manual sync catches up; acceptable for a soft analytics link.
  if (status === 'success') {
    if (provider !== 'susii') await reconcileParties(ctx);
    // Status rollup: freshly-synced SUSII invoices may settle open Sales Orders.
    await reconcileOrdersToInvoices(ctx);
  }
  return { provider, count: final?.processed ?? 0, status };
}
