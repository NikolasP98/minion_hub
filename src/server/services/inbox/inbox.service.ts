import { stockCountReadV1 } from '$server/modules/stock-counts.capabilities';
import { error } from '@sveltejs/kit';
import { and, desc, eq, inArray, isNull, lt, ne, or, sql } from 'drizzle-orm';
import { currentAmbientOrgTx } from '$server/db/ambient-org-tx';
import { getOrgTransactionDb } from '$server/db/pg-client';
import { applyOrgTxScope, withOrgCore, type CoreTx } from '$server/db/with-org-core';
import { appNotifications, appNotificationReads } from '$server/db/pg-inbox-schema';
import { isSusiiEnabled, lockFinanceImport } from '$server/services/finance-availability';
import { listOrgCapabilityKeys } from '$server/services/rbac.service';
import type { CoreCtx } from '$server/auth/core-ctx';

export type NotificationScope = 'global' | 'org' | 'role' | 'user';
export type NotificationSeverity = 'info' | 'warning' | 'critical';

export interface FeedItem {
  id: string;
  scope: NotificationScope;
  kind: string;
  severity: NotificationSeverity;
  title: string;
  body: string | null;
  href: string | null;
  createdAt: Date;
  resolvedAt: Date | null;
  readAt: Date | null;
  dismissedAt: Date | null;
}

export interface Draft {
  scope: NotificationScope;
  orgId?: string | null;
  capability?: string | null;
  profileId?: string | null;
  kind: string;
  severity?: NotificationSeverity;
  title: string;
  body?: string | null;
  href?: string | null;
  subjectType?: string | null;
  subjectId?: string | null;
  dedupeKey?: string | null;
  data?: Record<string, unknown>;
  expiresAt?: Date | null;
}

const a = appNotifications;
const r = appNotificationReads;

const COUNT_KIND = 'stock.physical_count.due';
const STOCK_ACTIONS = ['view', 'create', 'edit', 'delete', 'export', 'manage'] as const;

/** Column list a reader may see: global ∪ org (already org-filtered by RLS and
 *  the explicit org_id branch below) ∪ role where the reader holds the
 *  capability in THIS org ∪ user = the reader. Shared by listFeed, unreadCount
 *  and the per-id guard markRead/dismiss use before writing read state.
 *  Stock count rows ignore the cached keys: `countKeys` null admits every
 *  eligible one as a candidate, a list admits only those live capabilities. */
function visibilityPredicate(
  profileId: string,
  capabilityKeys: string[],
  countKeys: string[] | null,
) {
  const ordinary =
    capabilityKeys.length > 0
      ? and(ne(a.kind, COUNT_KIND), inArray(a.capability, capabilityKeys))
      : sql`false`;
  const counts =
    countKeys?.length === 0
      ? sql`false`
      : and(
          eq(a.kind, COUNT_KIND),
          countKeys ? inArray(a.capability, countKeys) : undefined,
          sql`(${stockCountReadV1.noticeEligible(a.orgId, a.subjectId)})`,
        );
  return or(
    eq(a.scope, 'global'),
    eq(a.scope, 'org'),
    and(eq(a.scope, 'role'), or(ordinary, counts)),
    and(eq(a.scope, 'user'), eq(a.profileId, profileId)),
  );
}

/** Live Stock capabilities that admit count rows, from a lock-free read-only snapshot
 *  in its own transaction. Refused or failed means no count rows, never a failed feed. */
async function liveCountKeys(ctx: CoreCtx): Promise<string[]> {
  try {
    const { resolveFreshCapabilitiesReadOnlyInTransaction } = await import('../rbac.service');
    // The RLS pool has one connection: end a shared request transaction before opening this one.
    const ambient = currentAmbientOrgTx();
    if (ambient && !ambient.closed) await ambient.release();
    const { capabilities } = await getOrgTransactionDb(ctx.db).transaction(
      async (tx) => {
        await applyOrgTxScope(tx, ctx.tenantId, ctx.profileId!);
        return resolveFreshCapabilitiesReadOnlyInTransaction(tx, ctx.tenantId, ctx.profileId!);
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
    if (!capabilities.can('stock', 'view') || !capabilities.can('stock.counts', 'view')) return [];
    return STOCK_ACTIONS.filter((action) => capabilities.can('stock', action)).map(
      (action) => `stock:${action}`,
    );
  } catch (err) {
    // A reader without membership is expected; anything else would hide count rows with no trace.
    if (!(
      err &&
      typeof err === 'object' &&
      'code' in err &&
      err.code === 'operator_principal_inactive'
    ))
      console.error('[inbox] live Stock access read failed', ctx.tenantId, err);
    return [];
  }
}

const MET_COUNT_ROWS = Symbol('met count rows');

/** Runs `work` once with every eligible count row as a candidate. Only when it
 *  returns MET_COUNT_ROWS (before writing anything) is live Stock access read,
 *  after that transaction has ended, and `work` run again with the answer. A
 *  feed without count rows therefore costs no extra query and takes no lock. */
async function withReaderScope<T>(
  ctx: CoreCtx,
  work: (
    tx: CoreTx,
    visible: ReturnType<typeof visibilityPredicate>,
    candidates: boolean,
  ) => Promise<T | typeof MET_COUNT_ROWS>,
): Promise<T> {
  if (!ctx.profileId) throw error(401, 'Authentication required');
  const capabilityKeys = await listOrgCapabilityKeys(ctx.tenantId, ctx.profileId);
  const run = (countKeys: string[] | null) =>
    withOrgCore(ctx, (tx) =>
      work(tx, visibilityPredicate(ctx.profileId!, capabilityKeys, countKeys), countKeys === null),
    );
  const first = await run(null);
  if (first !== MET_COUNT_ROWS) return first;
  return (await run(await liveCountKeys(ctx))) as T;
}

const isCount = sql<boolean>`${a.kind} = ${COUNT_KIND}`;
const inOrg = (ctx: CoreCtx) => or(isNull(a.orgId), eq(a.orgId, ctx.tenantId));

/** `expires_at`-aware "still active" filter — an expired row leaves the feed
 *  the same way a resolved one does, without needing a sweep job. */
const notExpired = or(isNull(a.expiresAt), sql`${a.expiresAt} > now()`);

export interface ListFeedOptions {
  kinds?: string[];
  includeResolved?: boolean;
  limit?: number;
  /** Opaque cursor = the ISO `created_at` of the last item on the previous page.
   *  TODO(handoff): ties at identical microsecond timestamps could skip a row;
   *  upgrade to a (created_at, id) composite cursor if that's ever observed. */
  cursor?: string;
}

export async function listFeed(
  ctx: CoreCtx,
  opts: ListFeedOptions = {},
): Promise<{ items: FeedItem[]; nextCursor: string | null }> {
  const limit = Math.min(Math.max(opts.limit ?? 20, 1), 100);
  return withReaderScope(ctx, async (tx, visible, candidates) => {
    const conditions = [inOrg(ctx), visible, notExpired];
    if (!opts.includeResolved) conditions.push(isNull(a.resolvedAt));
    // Dismissed is per reader and permanent for the feed (unreadCount agrees).
    conditions.push(isNull(r.dismissedAt));
    if (opts.kinds && opts.kinds.length > 0) conditions.push(inArray(a.kind, opts.kinds));
    if (opts.cursor) conditions.push(lt(a.createdAt, new Date(opts.cursor)));

    const rows = await tx
      .select({
        id: a.id,
        scope: a.scope,
        kind: a.kind,
        severity: a.severity,
        title: a.title,
        body: a.body,
        href: a.href,
        createdAt: a.createdAt,
        resolvedAt: a.resolvedAt,
        readAt: r.readAt,
        dismissedAt: r.dismissedAt,
      })
      .from(a)
      .leftJoin(r, and(eq(r.notificationId, a.id), eq(r.profileId, ctx.profileId!)))
      .where(and(...conditions))
      .orderBy(desc(a.createdAt))
      .limit(limit + 1);
    if (candidates && rows.some((row) => row.kind === COUNT_KIND)) return MET_COUNT_ROWS;

    const page = rows.slice(0, limit);
    const nextCursor = rows.length > limit ? page[page.length - 1].createdAt.toISOString() : null;
    return {
      items: page as unknown as FeedItem[],
      nextCursor,
    };
  });
}

export async function unreadCount(ctx: CoreCtx): Promise<number> {
  return withReaderScope(ctx, async (tx, visible, candidates) => {
    const [row] = await tx
      .select({
        count: sql<number>`count(*)`,
        counts: sql<number>`count(*) filter (where ${isCount})`,
      })
      .from(a)
      .leftJoin(r, and(eq(r.notificationId, a.id), eq(r.profileId, ctx.profileId!)))
      .where(
        and(
          inOrg(ctx),
          visible,
          notExpired,
          isNull(a.resolvedAt),
          isNull(r.readAt),
          isNull(r.dismissedAt),
        ),
      );
    if (candidates && Number(row?.counts ?? 0) > 0) return MET_COUNT_ROWS;
    return Number(row?.count ?? 0);
  });
}

async function upsertRead(
  tx: CoreTx,
  profileId: string,
  notificationId: string,
  field: 'readAt' | 'dismissedAt',
): Promise<void> {
  await tx
    .insert(r)
    .values({ profileId, notificationId, [field]: new Date() })
    .onConflictDoUpdate({
      target: [r.profileId, r.notificationId],
      set: { [field]: new Date() },
    });
}

/** Clicking one notification also clears every other unread row that shares
 *  its click target (href) — e.g. five "What's new" release rows that all
 *  link to /changelog clear together (owner request 2026-10-12). A null href
 *  can't fan out, so it falls back to just the clicked id. Returns every
 *  notification id actually marked read, for the caller to sync its list. */
export async function markRead(ctx: CoreCtx, notificationId: string): Promise<string[]> {
  return withReaderScope(ctx, async (tx, visible, candidates) => {
    const inScope = and(inOrg(ctx), visible);
    const [clicked] = await tx
      .select({ id: a.id, href: a.href, isCount })
      .from(a)
      .where(and(eq(a.id, notificationId), inScope))
      .limit(1);
    if (!clicked) throw error(404, 'Notification not found');

    const sameTarget = clicked.href !== null ? eq(a.href, clicked.href) : eq(a.id, clicked.id);
    const toMark = await tx
      .select({ id: a.id, isCount })
      .from(a)
      .leftJoin(r, and(eq(r.notificationId, a.id), eq(r.profileId, ctx.profileId!)))
      .where(and(sameTarget, inScope, notExpired, isNull(a.resolvedAt), isNull(r.readAt)));
    if (candidates && [clicked, ...toMark].some((row) => row.isCount)) return MET_COUNT_ROWS;

    const ids = toMark.length > 0 ? toMark.map((row) => row.id) : [clicked.id];
    const now = new Date();
    await tx
      .insert(r)
      .values(ids.map((id) => ({ profileId: ctx.profileId!, notificationId: id, readAt: now })))
      .onConflictDoUpdate({ target: [r.profileId, r.notificationId], set: { readAt: now } });
    return ids;
  });
}

/** Throws 404 if `notificationId` isn't visible to this reader — an id is
 *  guessable, so visibility is enforced before any read state is written. */
export async function dismiss(ctx: CoreCtx, notificationId: string): Promise<void> {
  await withReaderScope(ctx, async (tx, visible, candidates) => {
    const [row] = await tx
      .select({ id: a.id, isCount })
      .from(a)
      .where(and(eq(a.id, notificationId), inOrg(ctx), visible))
      .limit(1);
    if (!row) throw error(404, 'Notification not found');
    if (candidates && row.isCount) return MET_COUNT_ROWS;
    await upsertRead(tx, ctx.profileId!, notificationId, 'dismissedAt');
  });
}

export async function readAll(ctx: CoreCtx): Promise<number> {
  return withReaderScope(ctx, async (tx, visible, candidates) => {
    const unread = await tx
      .select({ id: a.id, isCount })
      .from(a)
      .leftJoin(r, and(eq(r.notificationId, a.id), eq(r.profileId, ctx.profileId!)))
      .where(and(inOrg(ctx), visible, notExpired, isNull(a.resolvedAt), isNull(r.readAt)));
    if (candidates && unread.some((row) => row.isCount)) return MET_COUNT_ROWS;
    if (unread.length === 0) return 0;
    const now = new Date();
    await tx
      .insert(r)
      .values(unread.map((v) => ({ profileId: ctx.profileId!, notificationId: v.id, readAt: now })))
      .onConflictDoUpdate({ target: [r.profileId, r.notificationId], set: { readAt: now } });
    return unread.length;
  });
}

function draftRow(draft: Draft) {
  return {
    scope: draft.scope,
    orgId: draft.orgId ?? null,
    capability: draft.capability ?? null,
    profileId: draft.profileId ?? null,
    kind: draft.kind,
    severity: draft.severity ?? 'info',
    title: draft.title,
    body: draft.body ?? null,
    href: draft.href ?? null,
    subjectType: draft.subjectType ?? null,
    subjectId: draft.subjectId ?? null,
    dedupeKey: draft.dedupeKey ?? null,
    data: draft.data ?? {},
    expiresAt: draft.expiresAt ?? null,
  };
}

/** 14 bound values per row; PostgreSQL caps one statement at 65,535. */
const INSERT_CHUNK = 1_000;

/** Producer API for many drafts: insert-or-skip on the dedupe key, like
 *  `upsertNotification`, in ONE transaction of ⌈N/1,000⌉ statements. Returns
 *  the number of rows actually inserted (an existing or resolved key, or a key
 *  repeated inside the batch, inserts nothing). A draft without a dedupe key
 *  inserts every time, as it does through `upsertNotification`. */
export async function insertNotifications(ctx: CoreCtx, drafts: Draft[]): Promise<number> {
  if (drafts.length === 0) return 0;
  return withOrgCore(ctx, async (tx) => {
    // The rule may have drafted a notice before a module switch withdrew Susii.
    const isSusiiNotice = (draft: Draft) =>
      draft.kind === 'finance.sync_failed' && draft.subjectId === 'susii';
    let admitted = drafts;
    if (drafts.some(isSusiiNotice)) {
      await lockFinanceImport(tx, ctx.tenantId);
      if (!(await isSusiiEnabled(ctx, tx))) {
        admitted = drafts.filter((draft) => !isSusiiNotice(draft));
      }
    }
    let inserted = 0;
    for (let i = 0; i < admitted.length; i += INSERT_CHUNK) {
      const rows = await tx
        .insert(a)
        .values(admitted.slice(i, i + INSERT_CHUNK).map(draftRow))
        // Same partial-index target as upsertNotification (see there).
        .onConflictDoNothing({ target: a.dedupeKey, where: sql`${a.dedupeKey} is not null` })
        .returning({ id: a.id });
      inserted += rows.length;
    }
    return inserted;
  });
}

/** Producer API: insert-or-skip on the dedupe key, returning the row's id
 *  either way (the existing id on a conflict). `ctx.tenantId` scopes the
 *  insert's RLS check for org/role/user drafts; global drafts (orgId
 *  undefined) still run inside an org-scoped txn (any org works — RLS allows
 *  org_id is null regardless of the active GUC). */
export async function upsertNotification(ctx: CoreCtx, draft: Draft): Promise<string> {
  return withOrgCore(ctx, async (tx) => {
    const [inserted] = await tx
      .insert(a)
      .values(draftRow(draft))
      // `app_notifications_dedupe_key_uniq` is a PARTIAL unique index (`where
      // dedupe_key is not null`) — Postgres only infers a partial index for
      // ON CONFLICT when the target's WHERE matches the index predicate
      // exactly; a bare `target` alone 500s with "no unique or exclusion
      // constraint matching the ON CONFLICT specification" (found via the QA
      // stack run, see PR). Mirrored in scripts/qa/seed/inbox.ts.
      .onConflictDoNothing({ target: a.dedupeKey, where: sql`${a.dedupeKey} is not null` })
      .returning({ id: a.id });
    if (inserted) return inserted.id;
    if (!draft.dedupeKey) throw error(500, 'upsertNotification conflict without a dedupe key');
    const [existing] = await tx
      .select({ id: a.id })
      .from(a)
      .where(eq(a.dedupeKey, draft.dedupeKey))
      .limit(1);
    if (!existing) throw error(500, 'upsertNotification lost its conflicting row');
    return existing.id;
  });
}

/** Producer API: resolve every unresolved row for the given dedupe keys
 *  (I2 — the condition cleared). Returns the number of rows resolved. */
export async function resolveByKeys(ctx: CoreCtx, keys: string[]): Promise<number> {
  if (keys.length === 0) return 0;
  return withOrgCore(ctx, async (tx) => {
    const rows = await tx
      .update(a)
      .set({ resolvedAt: new Date() })
      .where(and(inArray(a.dedupeKey, keys), isNull(a.resolvedAt)))
      .returning({ id: a.id });
    return rows.length;
  });
}
