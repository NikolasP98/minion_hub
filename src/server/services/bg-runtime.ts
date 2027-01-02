import { rejectSimulatedDelegation } from '$server/auth/effective-authority';
/**
 * Background-job runtime (hub-global).
 *
 * A generic durable runner so features survive navigation: work lives in the
 * `bg_jobs` table and is advanced server-side by a cron tick (or an authed
 * on-demand advance while a page is open). Features register a handler per
 * `type`; `advance()` does ONE bounded unit of work and reports whether more
 * remains. This module is feature-agnostic — group chat is just the first
 * consumer.
 */

import { and, asc, eq, gt, inArray, lte, or, sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { getCoreDb, getOrgTransactionDb } from '$server/db/pg-client';
import { bgJobs } from '$server/db/pg-schema/bg-jobs';
import { withAiUsageOrg } from '$server/ai-usage';
import { isEnforced, orgFeatureCheck, skippedField } from '$server/services/entitlements.service';

export type BgJob = typeof bgJobs.$inferSelect;
export type JobTransaction = Parameters<
  Parameters<ReturnType<typeof getCoreDb>['transaction']>[0]
>[0];
export type JobExecution = {
  jobId: string;
  tenantId: string;
  leaseGeneration: number;
  signal: AbortSignal;
  /** Remaining immutable admission budget; selected workers may use the full tick. */
  remainingMs: () => number;
  /** Stable across lease generations. Entity scope also joins duplicate jobs. */
  effectKey: (logicalStep: string, entityId?: string) => string;
  /** Short database-only transaction. Never hold this across a provider call. */
  withOwnership: <T>(operation: (tx: JobTransaction, current: BgJob) => Promise<T>) => Promise<T>;
};

export type AdvanceResult = {
  /** True when the job is complete and should be marked done. */
  done: boolean;
  /** Opaque progress state persisted for the next advance. */
  cursor?: unknown;
  /** Non-fatal status note (ignored unless `done`+`failed`). */
  error?: string;
  postponeUntil?: number;
  commitPostpone?: (tx: JobTransaction, current: BgJob) => Promise<void>;
};

/** Explicit database-only transient signal. Currently admitted only for booking_stock;
 * provider and arbitrary handler exceptions retain terminal-failure behavior. */
export class RetryableJobError extends Error {
  constructor() {
    super('Temporary database failure; waiting for lease expiry before retry');
    this.name = 'RetryableJobError';
  }
}

export type JobHandler = {
  type: string;
  /** Explicit opt-in for the Pulse family only. */
  pulseRetry?: boolean;
  /** Spec 043: the entitlement this job needs; an org without it gets the job finished as skipped. */
  feature?: string;
  /** Advance the job by one bounded step. Persist domain changes here. */
  advance: (job: BgJob, execution: JobExecution) => Promise<AdvanceResult>;
};

const handlers = new Map<string, JobHandler>();
let quiescing = false;
const outstanding = new Set<Promise<unknown>>();

function track<T>(work: Promise<T>): Promise<T> {
  outstanding.add(work);
  void work.then(
    () => outstanding.delete(work),
    () => outstanding.delete(work),
  );
  return work;
}

/** Stop execution admission without deleting durable queued intent. */
export function quiesceJobs(): void {
  quiescing = true;
}

/** Include callbacks still running after the lease-loss race has returned. */
export async function drainJobs(): Promise<void> {
  quiesceJobs();
  while (outstanding.size) await Promise.allSettled([...outstanding]);
}

/** Register a handler for a job `type`. Idempotent (last wins). */
export function registerJobHandler(h: JobHandler): void {
  handlers.set(h.type, h);
}

// TODO(handoff): Adopt JobExecution in statement_ingest, brain_ingest, brain_corpus_conversations/whatsapp and brain_corpus_business; their domain effects still need ownership gates. See meta proposals/2026-09-08-platform-qc-remediation.md (HDS-05).
const LEASE_MS = 60_000; // a claimed job is owned for this long before reclaim
const HEARTBEAT_MS = LEASE_MS / 3;
type Lease = Pick<BgJob, 'id' | 'tenantId' | 'leaseGeneration'>;

export type EnqueueJobInput = {
  tenantId: string;
  userId?: string | null;
  type: string;
  refId?: string | null;
  cursor?: unknown;
};

export async function enqueueJob(input: EnqueueJobInput): Promise<string> {
  rejectSimulatedDelegation();
  return insertJob(getCoreDb(), input);
}

export async function enqueueJobInTransaction(
  tx: JobTransaction,
  input: EnqueueJobInput,
): Promise<string> {
  return insertJob(tx, input);
}

async function insertJob(
  tx: Pick<JobTransaction, 'insert'>,
  input: EnqueueJobInput,
): Promise<string> {
  rejectSimulatedDelegation();
  const id = crypto.randomUUID();
  const now = Date.now();
  await tx.insert(bgJobs).values({
    id,
    tenantId: input.tenantId,
    userId: input.userId ?? null,
    type: input.type,
    refId: input.refId ?? null,
    status: 'queued',
    cursor: input.cursor !== undefined ? JSON.stringify(input.cursor) : null,
    attempts: 0,
    createdAt: now,
    updatedAt: now,
  });
  return id;
}

/** Cancel any active (queued/running) jobs for a domain entity. */
export async function cancelJobsByRef(refId: string): Promise<void> {
  await getCoreDb()
    .update(bgJobs)
    .set({
      status: 'cancelled',
      finishedAt: Date.now(),
      updatedAt: Date.now(),
      leaseUntil: null,
      leaseGeneration: sql`${bgJobs.leaseGeneration} + 1`,
    })
    .where(and(eq(bgJobs.refId, refId), inArray(bgJobs.status, ['queued', 'running'])));
}

/** Claim atomically and return the committed ownership generation. */
type Selection = { tenantId: string; ownerProfileId: string; types: readonly string[] };

async function claim(
  job: BgJob,
  selection?: Selection,
  types?: readonly string[],
): Promise<Lease | null> {
  const now = Date.now();
  const [lease] = await getCoreDb()
    .update(bgJobs)
    .set({
      status: 'running',
      leaseUntil: now + LEASE_MS,
      leaseGeneration: sql`${bgJobs.leaseGeneration} + 1`,
      startedAt: sql`coalesce(${bgJobs.startedAt}, ${now})`,
      updatedAt: now,
    })
    .where(
      and(
        eq(bgJobs.id, job.id),
        eq(bgJobs.tenantId, job.tenantId),
        eq(bgJobs.leaseGeneration, job.leaseGeneration),
        or(sql`${bgJobs.nextAttemptAt} is null`, lte(bgJobs.nextAttemptAt, now)),
        ...(selection
          ? [
              eq(bgJobs.tenantId, selection.tenantId),
              eq(bgJobs.userId, selection.ownerProfileId),
              inArray(bgJobs.type, [...selection.types]),
            ]
          : []),
        types && inArray(bgJobs.type, [...types]),
        or(
          eq(bgJobs.status, 'queued'),
          and(eq(bgJobs.status, 'running'), lte(bgJobs.leaseUntil, now)),
        ),
      ),
    )
    .returning({
      id: bgJobs.id,
      tenantId: bgJobs.tenantId,
      leaseGeneration: bgJobs.leaseGeneration,
    });
  return lease ?? null;
}

/** Expired ownership cannot be revived, even before a replacement claims it. */
function ownsLease(lease: Lease, now: number) {
  return and(
    eq(bgJobs.id, lease.id),
    eq(bgJobs.tenantId, lease.tenantId),
    eq(bgJobs.status, 'running'),
    eq(bgJobs.leaseGeneration, lease.leaseGeneration),
    gt(bgJobs.leaseUntil, now),
  );
}

async function finish(lease: Lease, status: 'done' | 'failed', error?: string) {
  const now = Date.now();
  await getCoreDb()
    .update(bgJobs)
    .set({ status, error: error ?? null, finishedAt: now, updatedAt: now, leaseUntil: null })
    .where(ownsLease(lease, now));
}

async function persistProgress(lease: Lease, cursor: unknown): Promise<boolean> {
  const now = Date.now();
  const rows = await getCoreDb()
    .update(bgJobs)
    .set({
      cursor: cursor !== undefined ? JSON.stringify(cursor) : null,
      leaseUntil: now + LEASE_MS,
      updatedAt: now,
    })
    .where(ownsLease(lease, now))
    .returning({ id: bgJobs.id });
  return rows.length === 1;
}

function heartbeat(lease: Lease) {
  let stopped = false;
  let pending = false;
  let lose!: () => void;
  const lost = new Promise<void>((resolve) => {
    lose = resolve;
  });
  const timer = setInterval(() => {
    if (stopped || pending) return;
    pending = true;
    const renew = async () => {
      try {
        const now = Date.now();
        const rows = await getCoreDb()
          .update(bgJobs)
          .set({ leaseUntil: now + LEASE_MS, updatedAt: now })
          .where(ownsLease(lease, now))
          .returning({ id: bgJobs.id });
        if (rows.length !== 1) lose();
      } catch {
        // Ownership cannot be established after a storage error: stop admission.
        lose();
      } finally {
        pending = false;
      }
    };
    void track(renew());
  }, HEARTBEAT_MS);
  timer.unref?.();
  return {
    lost,
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
  };
}

async function freshJob(jobId: string): Promise<BgJob | null> {
  const [row] = await getCoreDb().select().from(bgJobs).where(eq(bgJobs.id, jobId)).limit(1);
  return row ?? null;
}

/**
 * Advance a single job until it completes, is cancelled, or the time budget is
 * spent. Each handler.advance() is one model call / one bounded step.
 */
export function advanceJob(jobId: string, budgetMs = 25_000): Promise<boolean> {
  if (quiescing) return Promise.resolve(false);
  return track(advanceAdmittedJob(jobId, budgetMs));
}

async function advanceAdmittedJob(
  jobId: string,
  budgetMs: number,
  selection?: Selection,
  observedGeneration?: number,
  stats?: { skipped: number; done: number },
  types?: readonly string[],
): Promise<boolean> {
  const budgetNow = selection ? () => performance.now() : () => Date.now();
  const deadline = budgetNow() + budgetMs;
  const initial = await freshJob(jobId);
  if (
    !initial ||
    budgetNow() >= deadline ||
    (observedGeneration !== undefined && initial.leaseGeneration !== observedGeneration)
  )
    return false;
  const handler = handlers.get(initial.type);
  if (!handler || (initial.status !== 'queued' && initial.status !== 'running')) return false;
  const lease = await claim(initial, selection, types);
  if (!lease) return false;
  let invoked = false;
  const pulse = heartbeat(lease);
  const abort = new AbortController();
  const budgetExpired = Symbol('budget-expired');
  let expire!: (value: typeof budgetExpired) => void;
  const expiration = new Promise<typeof budgetExpired>((resolve) => {
    expire = resolve;
  });
  const deadlineTimer = selection
    ? setTimeout(
        () => {
          abort.abort();
          expire(budgetExpired);
        },
        Math.max(0, deadline - budgetNow()),
      )
    : undefined;
  deadlineTimer?.unref?.();
  const execution: JobExecution = {
    jobId: lease.id,
    tenantId: lease.tenantId,
    leaseGeneration: lease.leaseGeneration,
    signal: abort.signal,
    remainingMs: () => Math.max(0, deadline - budgetNow()),
    effectKey: (step, entityId = lease.id) =>
      createHash('sha256')
        .update(JSON.stringify([lease.tenantId, initial.type, entityId, step]))
        .digest('hex'),
    withOwnership: async (operation) =>
      getOrgTransactionDb(getCoreDb()).transaction(async (tx) => {
        const [current] = await tx
          .select()
          .from(bgJobs)
          .where(and(eq(bgJobs.id, lease.id), eq(bgJobs.tenantId, lease.tenantId)))
          .for('update');
        // Recheck after acquiring the lock: time spent waiting cannot extend authority.
        if (
          abort.signal.aborted ||
          !current ||
          current.status !== 'running' ||
          current.leaseGeneration !== lease.leaseGeneration ||
          (current.leaseUntil ?? 0) <= Date.now()
        ) {
          abort.abort();
          throw new Error('background job ownership lost');
        }
        const result = await operation(tx, current);
        if (abort.signal.aborted || (current.leaseUntil ?? 0) <= Date.now()) {
          abort.abort();
          throw new Error('background job ownership lost');
        }
        return result;
      }),
  };
  let lost = false;
  const leaseLost = Symbol('lease-lost');
  const loss: Promise<typeof leaseLost> = pulse.lost.then(() => {
    lost = true;
    abort.abort();
    return leaseLost;
  });
  try {
    while (!quiescing && !lost && budgetNow() < deadline) {
      const job = await freshJob(jobId);
      if (selection && (abort.signal.aborted || budgetNow() >= deadline)) {
        abort.abort();
        return invoked;
      }
      if (
        quiescing ||
        lost ||
        !job ||
        job.status !== 'running' ||
        job.tenantId !== lease.tenantId ||
        job.leaseGeneration !== lease.leaseGeneration ||
        (job.leaseUntil ?? 0) <= Date.now()
      )
        return invoked;
      let result: AdvanceResult;
      try {
        // Losing the lease ends our wait, not the external operation. Promise.race
        // retains a rejection handler for a callback that settles after cancellation.
        if (selection && (abort.signal.aborted || budgetNow() >= deadline)) {
          abort.abort();
          return invoked;
        }
        const denied =
          handler.feature && isEnforced()
            ? await orgFeatureCheck(job.tenantId, handler.feature, `job:${job.type}`)
            : null;
        // A failed plan lookup is transient: leave the lease to expire so a later tick retries.
        if (denied === 'lookup_error') return invoked;
        if (denied) {
          // Finishes the job as failed with a named reason, so it is not re-leased.
          if (stats) stats.skipped += 1;
          result = { done: true, error: 'skipped_by_entitlement' };
        } else {
          invoked = true;
          const outcome = await Promise.race([
            // The org rides the AI usage scope so the model-call backstop knows whose job this is.
            track(withAiUsageOrg(job.tenantId, job.type, () => handler.advance(job, execution))),
            loss,
            expiration,
          ]);
          if (outcome === leaseLost || outcome === budgetExpired || lost) return invoked;
          result = outcome;
        }
      } catch (err) {
        if (err instanceof RetryableJobError && job.type === 'booking_stock') {
          // One attempt per lease: no hot loop and no cursor mutation. The normal
          // expiry/reclaim path resumes the last committed domain checkpoint.
          if (!lost) {
            try {
              await getCoreDb()
                .update(bgJobs)
                .set({
                  attempts: sql`${bgJobs.attempts} + 1`,
                  error: err.message,
                  updatedAt: Date.now(),
                })
                .where(ownsLease(lease, Date.now()));
            } catch {
              // The outage may also prevent this diagnostic write. Retaining
              // the persisted lease is sufficient for a later tick to reclaim.
            }
          }
          return invoked;
        }
        if (!lost) await finish(lease, 'failed', err instanceof Error ? err.message : String(err));
        return invoked;
      }
      if (result.postponeUntil !== undefined) {
        const until = result.postponeUntil;
        if (
          !handler.pulseRetry ||
          !['pulse_dispatch', 'pulse_digest'].includes(job.type) ||
          !result.commitPostpone ||
          !Number.isFinite(until) ||
          until <= Date.now() ||
          until > Date.now() + 30_000
        ) {
          await finish(lease, 'failed', 'Invalid Pulse postponement');
          return invoked;
        }
        const commit = result.commitPostpone;
        await execution.withOwnership(async (tx, current) => {
          await commit(tx, current);
          await tx
            .update(bgJobs)
            .set({
              status: 'queued',
              cursor: result.cursor === undefined ? current.cursor : JSON.stringify(result.cursor),
              nextAttemptAt: until,
              leaseUntil: null,
              leaseGeneration: sql`${bgJobs.leaseGeneration} + 1`,
              updatedAt: Date.now(),
            })
            .where(ownsLease(lease, Date.now()));
        });
        return invoked;
      }
      if (result.done) {
        await finish(lease, result.error ? 'failed' : 'done', result.error);
        if (stats && !result.error) stats.done += 1;
        return invoked;
      }
      if (!(await persistProgress(lease, result.cursor))) return invoked;
    }
    return invoked;
    // The budget bounds admission, not a callback already in flight. Leave the
    // final lease to expire so a future tick resumes the persisted cursor.
  } finally {
    if (deadlineTimer) clearTimeout(deadlineTimer);
    pulse.stop();
    abort.abort();
  }
}

/**
 * Cron entrypoint: advance every resumable job within an overall budget. With `types`, only jobs of
 * those types, and `failed` counts the started ones that did not end as done.
 */
export async function runTick(
  budgetMs = 50_000,
  types?: readonly string[],
): Promise<{ advanced: number; failed?: number; skippedByEntitlement?: number }> {
  if (quiescing) return { advanced: 0 };
  const db = getCoreDb();
  const now = Date.now();
  const resumable = await db
    .select({ id: bgJobs.id })
    .from(bgJobs)
    .where(
      and(
        types && inArray(bgJobs.type, [...types]),
        or(sql`${bgJobs.nextAttemptAt} is null`, lte(bgJobs.nextAttemptAt, now)),
        or(
          eq(bgJobs.status, 'queued'),
          and(eq(bgJobs.status, 'running'), lte(bgJobs.leaseUntil, now)),
        ),
      ),
    )
    .orderBy(asc(bgJobs.updatedAt))
    .limit(20);
  const deadline = Date.now() + budgetMs;
  let advanced = 0;
  const stats = { skipped: 0, done: 0 };
  for (const { id } of resumable) {
    if (quiescing || Date.now() >= deadline) break;
    const remaining = deadline - Date.now();
    const work = advanceAdmittedJob(
      id,
      Math.min(remaining, 25_000),
      undefined,
      undefined,
      stats,
      types,
    );
    if (await track(work)) advanced += 1;
  }
  return {
    advanced,
    ...(types && { failed: advanced - stats.done }),
    ...skippedField(stats.skipped),
  };
}

/** Trusted, bounded Pulse-only admission. Predicates precede LIMIT and repeat at claim. */
export async function runSelectedTick(
  input: Selection & { budgetMs: number; maxCandidates?: number },
): Promise<{ advanced: number; skippedByEntitlement?: number }> {
  if (
    !input.tenantId ||
    !input.ownerProfileId ||
    !input.types.length ||
    input.types.some((type) => !['pulse_dispatch', 'pulse_digest'].includes(type))
  )
    throw new Error('Invalid selected job scope');
  if (!Number.isFinite(input.budgetMs) || input.budgetMs <= 0 || input.budgetMs > 50_000)
    throw new Error('Invalid selected budget');
  const cap = input.maxCandidates ?? 20;
  if (!Number.isInteger(cap) || cap < 1 || cap > 20)
    throw new Error('Invalid selected candidate cap');
  if (quiescing) return { advanced: 0 };
  const selection: Selection = Object.freeze({
    tenantId: input.tenantId,
    ownerProfileId: input.ownerProfileId,
    types: Object.freeze([...input.types]),
  });
  const deadline = performance.now() + input.budgetMs;
  const now = Date.now();
  const candidates = await getCoreDb()
    .select({ id: bgJobs.id, generation: bgJobs.leaseGeneration })
    .from(bgJobs)
    .where(
      and(
        eq(bgJobs.tenantId, selection.tenantId),
        eq(bgJobs.userId, selection.ownerProfileId),
        inArray(bgJobs.type, [...selection.types]),
        or(sql`${bgJobs.nextAttemptAt} is null`, lte(bgJobs.nextAttemptAt, now)),
        or(
          eq(bgJobs.status, 'queued'),
          and(eq(bgJobs.status, 'running'), lte(bgJobs.leaseUntil, now)),
        ),
      ),
    )
    .orderBy(asc(bgJobs.updatedAt), asc(bgJobs.id))
    .limit(cap);
  let advanced = 0;
  const stats = { skipped: 0, done: 0 };
  for (const candidate of candidates) {
    if (quiescing || performance.now() >= deadline) break;
    if (
      await track(
        advanceAdmittedJob(
          candidate.id,
          deadline - performance.now(),
          selection,
          candidate.generation,
          stats,
        ),
      )
    )
      advanced += 1;
  }
  return { advanced, ...skippedField(stats.skipped) };
}
