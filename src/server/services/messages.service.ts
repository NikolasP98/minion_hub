import { and, eq, gte, lte, desc, sql, type SQL } from 'drizzle-orm';
import { messages } from '@minion-stack/db/pg';
import { cached, invalidateTags, keys, tags } from '@minion-stack/cache';
import { withOrg, type LedgerTx } from '$server/db/pg-ledger-client';
import { getCoreDb } from '$server/db/pg-client';
import type { LedgerAdmit } from './custody-ledger-fence';
import type { CoreTx } from '$server/db/with-org-core';
import { enqueueConversationBrainChanges } from './brain-corpus-jobs.service';

/** Cache tags for message-ledger reads (omnichat conversations/threads). */
const messageTags = (orgId: string) => tags.tenantDomain(orgId, 'messages');

/** Bust cached ledger reads after a write. Never lets a cache error fail ingest. */
export async function bustMessageCaches(orgId: string): Promise<void> {
  try {
    await invalidateTags([...messageTags(orgId)]);
  } catch (cause) {
    console.warn('[messages] cache invalidation failed (stale until TTL)', cause);
  }
}

export interface IngestRow {
  clientId: string;
  direction: 'inbound' | 'outbound';
  channel: string;
  accountId: string | null;
  chatId: string | null;
  isGroup: boolean | null;
  senderId: string | null;
  senderName: string | null;
  senderHandle: string | null;
  isBot: boolean | null;
  content: string | null;
  messageId: string | null;
  agentId: string | null;
  sessionKey: string | null;
  success: boolean | null;
  error: string | null;
  occurredAt: number | null;
  metadata: Record<string, unknown>;
  /** Spec 204 step 3.5: custody generation of the holder that produced the row. */
  custodyGeneration?: number | null;
}

export interface RoutingPatch {
  clientId: string;
  agentId: string | null;
  sessionKey: string;
  /** Spec 204 step 3.5: custody generation of the holder that produced the patch. */
  custodyGeneration?: number | null;
}

export interface MessageIngestResult {
  accepted: number;
  acceptedClientIds: string[];
  effectEligibleClientIds?: string[];
  brainJobId: string | null;
}

export interface MessageIngestStats {
  persisted: number;
  latestPersistedAt: number | null;
}

export type MessageInsert = typeof messages.$inferInsert;

/** Postgres drivers may return timestamp aggregates as Date, ISO text, or epoch numbers. */
export function toTimestampMs(value: unknown): number | null {
  if (value == null) return null;
  if (value instanceof Date) {
    const timestamp = value.getTime();
    return Number.isFinite(timestamp) ? timestamp : null;
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || value.trim() === '') return null;
  const numeric = Number(value);
  if (Number.isFinite(numeric)) return numeric;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : null;
}

/** Pure mapping from an ingest row → Drizzle insert values (testable without a DB). */
export function toInsertValues(
  row: IngestRow,
  orgId: string,
  gatewayId: string | null,
): MessageInsert {
  return {
    clientId: row.clientId,
    orgId,
    gatewayId: gatewayId ?? null,
    direction: row.direction,
    channel: row.channel,
    accountId: row.accountId,
    chatId: row.chatId,
    isGroup: row.isGroup,
    senderId: row.senderId,
    senderName: row.senderName,
    senderHandle: row.senderHandle,
    isBot: row.isBot,
    content: row.content,
    messageId: row.messageId,
    agentId: row.agentId,
    sessionKey: row.sessionKey,
    success: row.success,
    error: row.error,
    occurredAt: typeof row.occurredAt === 'number' ? new Date(row.occurredAt) : null,
    metadata: row.metadata ?? {},
  };
}

export const MESSAGE_CONFLICT_TARGET = [messages.orgId, messages.clientId];

const ON_CONFLICT = {
  target: MESSAGE_CONFLICT_TARGET,
  setWhere: sql`not ${messages}.whatsapp_s1_capture`,
  set: {
    agentId: sql`excluded.agent_id`,
    sessionKey: sql`excluded.session_key`,
    success: sql`excluded.success`,
    error: sql`excluded.error`,
    // Fill-if-null only: lets a re-sync backfill names on rows ingested before
    // the source started sending them, without ever clobbering an existing one.
    senderName: sql`coalesce(${messages.senderName}, excluded.sender_name)`,
  },
} as const;

async function matchesProtectedReplay(
  tx: Pick<LedgerTx, 'execute'>,
  value: MessageInsert,
  gatewayId: string | undefined,
): Promise<boolean> {
  if (
    value.channel !== 'whatsapp' ||
    value.direction !== 'inbound' ||
    !value.accountId ||
    !value.messageId ||
    !gatewayId
  ) {
    return false;
  }
  const rows = await tx.execute<{
    gateway_id: string | null;
    channel: string;
    account_id: string | null;
    message_id: string | null;
    direction: string;
    whatsapp_s1_capture: boolean;
  }>(sql`
    select gateway_id, channel, account_id, message_id, direction, whatsapp_s1_capture
    from messages
    where org_id = ${value.orgId}
      and (client_id = ${value.clientId} or
        (channel = 'whatsapp' and account_id = ${value.accountId}
          and message_id = ${value.messageId}))
    limit 2
  `);
  if (rows.length !== 1) return false;
  const [row] = rows;
  return (
    row.whatsapp_s1_capture &&
    row.channel === value.channel &&
    row.direction === value.direction &&
    row.account_id === value.accountId &&
    row.message_id === value.messageId &&
    row.gateway_id === gatewayId
  );
}

export function acceptedIngestRows(rows: IngestRow[], acceptedClientIds: string[]): IngestRow[] {
  const accepted = new Set(acceptedClientIds);
  return rows.filter((row) => accepted.has(row.clientId));
}

async function enqueueBrainChangesAfterCommit(
  orgId: string,
  rows: IngestRow[],
  acceptedClientIds: string[],
): Promise<string | null> {
  try {
    return await enqueueConversationBrainChanges(
      orgId,
      acceptedIngestRows(rows, acceptedClientIds),
    );
  } catch (cause) {
    // The ledger commit already succeeded. Never return a false ingest failure
    // to the gateway (which would replay the batch); durable reconciliation is
    // the repair path if queue insertion is temporarily unavailable.
    console.error('[brain-corpus] post-commit enqueue failed; reconcile will repair', cause);
    return null;
  }
}

export type OwnedMessageInsertResult = Pick<MessageIngestResult, 'accepted' | 'acceptedClientIds'>;

function messageSqlState(error: unknown): string | null {
  let current = error;
  for (let depth = 0; depth < 5 && current && typeof current === 'object'; depth++) {
    const candidate = current as { code?: unknown; cause?: unknown };
    if (typeof candidate.code === 'string' && /^[0-9A-Z]{5}$/.test(candidate.code)) {
      return candidate.code;
    }
    current = candidate.cause;
  }
  return null;
}

function isPermanentMessageRowError(error: unknown): boolean {
  const code = messageSqlState(error);
  return code !== null && (code.startsWith('22') || code.startsWith('23'));
}

/**
 * Meta-owned transaction seam. The caller supplies a short lease-checked core
 * transaction; provider I/O and post-commit cache/brain work stay outside it.
 */
export async function insertMessagesInOwnedTransaction(
  tx: CoreTx,
  orgId: string,
  gatewayId: string | null,
  rows: IngestRow[],
): Promise<OwnedMessageInsertResult> {
  if (rows.length === 0) return { accepted: 0, acceptedClientIds: [] };
  const values = rows.map((row) => toInsertValues(row, orgId, gatewayId));
  try {
    // The savepoint keeps the outer ownership transaction usable if one row
    // poisons the bulk statement.
    const written = await tx.transaction((bulk) =>
      bulk
        .insert(messages)
        .values(values)
        .onConflictDoUpdate(ON_CONFLICT)
        .returning({ clientId: messages.clientId }),
    );
    return {
      accepted: written.length,
      acceptedClientIds: written.map((value) => value.clientId),
    };
  } catch (bulkErr) {
    // Only row data/integrity failures are safe to isolate. Retrying a lock,
    // timeout, connection, or statement failure row by row could advance the
    // Meta cursor after no durable ledger write.
    if (!isPermanentMessageRowError(bulkErr)) throw bulkErr;

    const acceptedClientIds: string[] = [];
    const rejectedClasses = new Map<string, number>();
    for (const value of values) {
      try {
        const written = await tx.transaction((savepoint) =>
          savepoint
            .insert(messages)
            .values(value)
            .onConflictDoUpdate(ON_CONFLICT)
            .returning({ clientId: messages.clientId }),
        );
        if (written.length > 0) acceptedClientIds.push(value.clientId);
      } catch (rowErr) {
        if (!isPermanentMessageRowError(rowErr)) throw rowErr;
        const sqlStateClass = messageSqlState(rowErr)?.slice(0, 2) ?? 'unknown';
        rejectedClasses.set(sqlStateClass, (rejectedClasses.get(sqlStateClass) ?? 0) + 1);
      }
    }
    console.warn('[ingest] isolated permanent message row failures', {
      bulkSqlStateClass: messageSqlState(bulkErr)?.slice(0, 2) ?? 'unknown',
      accepted: acceptedClientIds.length,
      rejected: values.length - acceptedClientIds.length,
      rejectedSqlStateClasses: [...rejectedClasses.entries()].slice(0, 4),
    });
    return { accepted: acceptedClientIds.length, acceptedClientIds };
  }
}

/** Run only after the owned transaction has committed successfully. */
export async function completeOwnedMessageInsert(
  orgId: string,
  rows: IngestRow[],
  result: OwnedMessageInsertResult,
): Promise<MessageIngestResult> {
  if (result.accepted > 0) await bustMessageCaches(orgId);
  const brainJobId = await enqueueBrainChangesAfterCommit(orgId, rows, result.acceptedClientIds);
  return { ...result, brainJobId };
}

/**
 * Insert ingested rows; idempotent on client_id.
 *
 * Fast path is one bulk insert. If ANY row is unpersistable (a constraint or
 * encoding error), Postgres aborts the whole statement — which used to 500 the
 * ingest endpoint, so the gateway flusher marked the entire batch failed and
 * retried forever, clogging its outbox behind a single poison row. So on a bulk
 * failure we fall back to per-row inserts (savepoint each) and drop only the
 * rows that can't be stored. Bad rows never block the queue again.
 */
export async function insertMessagesDetailed(
  orgId: string,
  gatewayId: string | null,
  submitted: IngestRow[],
  admit?: LedgerAdmit<IngestRow>,
): Promise<MessageIngestResult> {
  if (submitted.length === 0) return { accepted: 0, acceptedClientIds: [], brainJobId: null };
  // `admit` (the custody fence) decides inside each write transaction what may be stored.
  let rows = submitted;
  let values = rows.map((r) => toInsertValues(r, orgId, gatewayId));
  const verifyWhatsAppReplay = Boolean(
    gatewayId &&
    submitted.some(
      (row) =>
        row.channel === 'whatsapp' && row.direction === 'inbound' && row.accountId && row.messageId,
    ),
  );
  let canonicalGatewayId: string | undefined;
  const beforeRole =
    admit || verifyWhatsAppReplay
      ? async (tx: LedgerTx) => {
          if (admit) {
            rows = await admit(tx, submitted);
            values = rows.map((r) => toInsertValues(r, orgId, gatewayId));
          }
          if (verifyWhatsAppReplay) {
            const candidates = await tx.execute<{ id: string; org_id: string | null }>(sql`
        select id, org_id from gateway
        where id::text = ${gatewayId} or legacy_server_id = ${gatewayId}
        limit 2
        for share
      `);
            const gateway = candidates.length === 1 ? candidates[0] : undefined;
            canonicalGatewayId = gateway?.org_id === orgId ? gateway.id : undefined;
          }
        }
      : undefined;
  let acceptedClientIds: string[];
  let effectEligibleClientIds: string[];
  try {
    const result = await withOrg(
      orgId,
      async (tx) => {
        if (!values.length) return { accepted: [], written: [] };
        const writtenRows = await tx
          .insert(messages)
          .values(values)
          .onConflictDoUpdate(ON_CONFLICT)
          .returning({ clientId: messages.clientId });
        const written = writtenRows.map(({ clientId }) => clientId);
        const writtenSet = new Set(written);
        const accepted: string[] = [];
        for (const value of values) {
          if (
            writtenSet.has(value.clientId) ||
            (await matchesProtectedReplay(tx, value, canonicalGatewayId))
          ) {
            accepted.push(value.clientId);
          }
        }
        return { accepted, written };
      },
      beforeRole,
    );
    acceptedClientIds = result.accepted;
    effectEligibleClientIds = result.written;
  } catch (bulkErr) {
    acceptedClientIds = [];
    effectEligibleClientIds = [];
    await withOrg(
      orgId,
      async (tx) => {
        for (const v of values) {
          try {
            // Nested tx = SAVEPOINT: a failed row rolls back to the savepoint and
            // leaves the outer transaction usable for the rest of the batch.
            const written = await tx.transaction((sp) =>
              sp
                .insert(messages)
                .values(v)
                .onConflictDoUpdate(ON_CONFLICT)
                .returning({ clientId: messages.clientId }),
            );
            if (written.length > 0) {
              acceptedClientIds.push(v.clientId);
              effectEligibleClientIds.push(v.clientId);
            } else if (await matchesProtectedReplay(tx, v, canonicalGatewayId)) {
              acceptedClientIds.push(v.clientId);
            }
          } catch (rowErr) {
            if (
              messageSqlState(rowErr) === '23505' &&
              (await matchesProtectedReplay(tx, v, canonicalGatewayId))
            ) {
              acceptedClientIds.push(v.clientId);
              continue;
            }
            console.warn(
              '[ingest] rejecting unpersistable message',
              messageSqlState(rowErr) ?? 'unknown',
            );
          }
        }
      },
      beforeRole,
    );
    console.warn('[ingest] bulk insert fell back to per-row writes', {
      sqlState: messageSqlState(bulkErr) ?? 'unknown',
      accepted: acceptedClientIds.length,
      submitted: values.length,
    });
  }
  if (effectEligibleClientIds.length > 0) await bustMessageCaches(orgId);
  const brainJobId =
    effectEligibleClientIds.length > 0
      ? await enqueueBrainChangesAfterCommit(orgId, rows, effectEligibleClientIds)
      : null;
  return {
    accepted: acceptedClientIds.length,
    acceptedClientIds,
    ...(effectEligibleClientIds.length !== acceptedClientIds.length
      ? { effectEligibleClientIds }
      : {}),
    brainJobId,
  };
}

/** Backward-compatible count-only facade for in-process callers. */
export async function insertMessages(
  orgId: string,
  gatewayId: string | null,
  rows: IngestRow[],
): Promise<number> {
  return (await insertMessagesDetailed(orgId, gatewayId, rows)).accepted;
}

/**
 * Authoritative, post-commit persistence count for one gateway account.
 * `since` scopes the total to the current history-sync session when supplied.
 */
export async function getMessageIngestStats(
  orgId: string,
  filters: {
    gatewayId?: string;
    channel: string;
    accountId: string;
    since?: number;
  },
): Promise<MessageIngestStats> {
  const conds: SQL[] = [
    eq(messages.orgId, orgId),
    eq(messages.channel, filters.channel),
    eq(messages.accountId, filters.accountId),
    sql`not ${messages}.whatsapp_s1_capture`,
  ];
  if (filters.gatewayId !== undefined) conds.push(eq(messages.gatewayId, filters.gatewayId));
  if (filters.since !== undefined) {
    conds.push(gte(messages.createdAt, new Date(filters.since)));
  }
  return withOrg(orgId, async (tx) => {
    const [row] = await tx
      .select({
        persisted: sql<number>`count(*)::int`,
        latestPersistedAt: sql<Date | null>`max(${messages.createdAt})`,
      })
      .from(messages)
      .where(and(...conds));
    return {
      persisted: row?.persisted ?? 0,
      latestPersistedAt: toTimestampMs(row?.latestPersistedAt),
    };
  });
}

/** Apply late routing backfills, keyed by client_id. */
export async function applyRoutingPatches(
  orgId: string,
  submitted: RoutingPatch[],
  admit?: LedgerAdmit<RoutingPatch>,
): Promise<void> {
  if (submitted.length === 0) return;
  let patches = submitted;
  const beforeRole = admit
    ? async (tx: LedgerTx) => {
        patches = await admit(tx, submitted);
      }
    : undefined;
  await withOrg(
    orgId,
    async (tx) => {
      if (patches.length === 0) return;
      // Single set-based update from an inline VALUES table, keyed on client_id.
      // First row is cast so Postgres infers the column types (agent_id is nullable).
      const rows = sql.join(
        patches.map((p, i) =>
          i === 0
            ? sql`(${p.clientId}::text, ${p.agentId}::text, ${p.sessionKey}::text)`
            : sql`(${p.clientId}, ${p.agentId}, ${p.sessionKey})`,
        ),
        sql`, `,
      );
      return tx.execute(sql`
      update messages m set agent_id = v.agent_id, session_key = v.session_key
      from (values ${rows}) as v(client_id, agent_id, session_key)
      where m.client_id = v.client_id
        and not m.whatsapp_s1_capture
    `);
    },
    beforeRole,
  );
}

export interface ListFilters {
  channel?: string;
  chatId?: string;
  accountId?: string;
  agentId?: string;
  since?: number;
  until?: number;
  limit?: number;
  offset?: number;
}

export interface RecentConversation {
  channel: string;
  chatId: string;
  accountId: string | null;
  isGroup: boolean | null;
  direction: 'inbound' | 'outbound';
  content: string | null;
  occurredAt: number | null;
  /** Latest known counterparty name (from the last named inbound message). */
  senderName: string | null;
  senderHandle: string | null;
  /** Inbound messages after our last reply; null until the precomputed threads are ready. */
  unreadCount: number | null;
}

interface RecentConversationRow {
  channel: string;
  chat_id: string;
  account_id: string | null;
  is_group: boolean | null;
  direction: 'inbound' | 'outbound';
  content: string | null;
  occurred_at: unknown;
  sender_name: string | null;
  sender_handle: string | null;
  unread_count?: string | number | null;
}

/**
 * Most recent conversation threads across ALL channels: the latest message per
 * (channel, chat_id), newest first. The counterparty name comes from the last
 * named INBOUND message (the latest row may be ours, whose sender is us).
 *
 * Cached per page: ingest/send bust the tag, so the TTL only bounds staleness
 * when invalidation can't reach this instance (memory backend on serverless).
 */
export async function listRecentConversations(
  orgId: string,
  limit = 25,
  offset = 0,
  { fresh = false } = {},
): Promise<RecentConversation[]> {
  // TODO(handoff): add the sending account to conversation and thread keys
  // together. See meta: proposals/2026-12-08-whatsapp-persistent-hub-inbox.md (slice 7).
  // The precomputed table is current on every insert, so it needs no cache (a Valkey hit from
  // cle1 costs more than this read).
  if (await inboxThreadsReady()) {
    try {
      return await loadThreadRows(orgId, limit, offset);
    } catch (err) {
      threadsReady = false;
      console.warn('[messages] crm_chat_threads read failed; using the ledger', err);
    }
  }
  if (fresh) return loadRecentConversations(orgId, limit, offset);
  return cached(
    keys.hub('omnichat-convos', { t: orgId, d: { n: limit, o: offset } }),
    { ttl: '2m', swr: '30s', tags: [...messageTags(orgId)] },
    () => loadRecentConversations(orgId, limit, offset),
  );
}

let threadsReady = false;

/** True once the batched backfill (migration 20261217130000) has finished; then stays true. */
// TODO(handoff): production stays on the ledger until someone runs
// `call public.crm_chat_threads_backfill(500)` after the migration (its ledger is above the
// in-migration bound). See meta: proposals/2026-12-16-hub-load-speed-b-open-ends.md.
async function inboxThreadsReady(): Promise<boolean> {
  if (threadsReady) return true;
  try {
    const rows = (await getCoreDb().execute(
      sql`select 1 from crm_chat_threads_state where backfilled_at is not null`,
    )) as unknown as unknown[];
    threadsReady = rows.length > 0;
  } catch {
    threadsReady = false; // table absent (rolled back): read the ledger
  }
  return threadsReady;
}

/** One row per thread from `crm_chat_threads`, same order and fields as the ledger query. */
async function loadThreadRows(
  orgId: string,
  limit: number,
  offset: number,
): Promise<RecentConversation[]> {
  return withOrg(orgId, async (tx) => {
    const rows = (await tx.execute(sql`
      select channel, chat_id, last_at as occurred_at, account_id, is_group, direction, content,
             sender_name, sender_handle, unread_count
      from crm_chat_threads
      where org_id = ${orgId}
      order by last_at desc nulls last, channel, chat_id
      limit ${Math.min(limit, 100)} offset ${Math.max(offset, 0)}
    `)) as unknown as RecentConversationRow[];
    return rows.map(toRecentConversation);
  });
}

function toRecentConversation(r: RecentConversationRow): RecentConversation {
  return {
    channel: r.channel,
    chatId: r.chat_id,
    accountId: r.account_id,
    isGroup: r.is_group,
    // A thread whose every message is empty (all-media) has no snippet row.
    direction: r.direction ?? 'inbound',
    content: r.content,
    occurredAt: toTimestampMs(r.occurred_at),
    senderName: r.sender_name,
    senderHandle: r.sender_handle,
    unreadCount: r.unread_count == null ? null : Number(r.unread_count),
  };
}

/**
 * Perf shape (measured on prod, 270k rows): GROUP BY over an INDEX-ONLY scan of
 * messages_org_chat_idx picks the page of thread keys (~100ms warm), then two
 * lateral index probes per page row fetch the latest message + last named
 * inbound sender. The previous DISTINCT ON over full wide rows spilled a 10MB
 * disk sort (~14s cold). Index-only depends on a healthy visibility map —
 * autovacuum keeps it; a stale one shows up as Heap Fetches in EXPLAIN.
 */
async function loadRecentConversations(
  orgId: string,
  limit: number,
  offset: number,
): Promise<RecentConversation[]> {
  return withOrg(orgId, async (tx) => {
    const rows = (await tx.execute(sql`
      with threads as (
        select channel, chat_id, max(occurred_at) as last_at
        from messages
        where org_id = ${orgId} and chat_id is not null
        group by channel, chat_id
        order by max(occurred_at) desc nulls last
        limit ${Math.min(limit, 100)} offset ${Math.max(offset, 0)}
      )
      select t.channel, t.chat_id, t.last_at as occurred_at,
             l.account_id, l.is_group, l.direction, l.content,
             n.sender_name, n.sender_handle
      from threads t
      left join lateral (
        -- Last message WITH text: media/attachment rows are stored with empty
        -- content (IG polling can't fetch them), useless as a snippet.
        select account_id, is_group, direction, content from messages m
        where m.org_id = ${orgId} and m.channel = t.channel and m.chat_id = t.chat_id
          and m.content is not null and m.content <> ''
        order by m.occurred_at desc nulls last limit 1
      ) l on true
      left join lateral (
        select sender_name, sender_handle from messages m
        where m.org_id = ${orgId} and m.channel = t.channel and m.chat_id = t.chat_id
          and m.direction = 'inbound' and m.sender_name is not null
        order by m.occurred_at desc nulls last limit 1
      ) n on true
      order by t.last_at desc nulls last
    `)) as unknown as RecentConversationRow[];
    return rows.map(toRecentConversation);
  });
}

/** List messages for an org (RLS also enforces org isolation as a backstop). */
export async function listMessages(orgId: string, filters: ListFilters) {
  return withOrg(orgId, async (tx) => {
    const conds: SQL[] = [eq(messages.orgId, orgId)];
    if (filters.channel) conds.push(eq(messages.channel, filters.channel));
    if (filters.chatId) conds.push(eq(messages.chatId, filters.chatId));
    if (filters.accountId) conds.push(eq(messages.accountId, filters.accountId));
    if (filters.agentId) conds.push(eq(messages.agentId, filters.agentId));
    if (filters.since) conds.push(gte(messages.occurredAt, new Date(filters.since)));
    if (filters.until) conds.push(lte(messages.occurredAt, new Date(filters.until)));
    return tx
      .select()
      .from(messages)
      .where(and(...conds))
      .orderBy(desc(messages.occurredAt))
      .limit(Math.min(filters.limit ?? 100, 500))
      .offset(filters.offset ?? 0);
  });
}

export type LedgerMessage = typeof messages.$inferSelect;

/**
 * One conversation's recent messages (newest first), cached under the same tag
 * as the conversation list so any ingest/send refreshes both.
 */
export async function listThreadMessages(
  orgId: string,
  channel: string,
  chatId: string,
  limit = 60,
  { fresh = false } = {},
): Promise<LedgerMessage[]> {
  if (fresh) return listMessages(orgId, { channel, chatId, limit });
  return cached(
    keys.hub('omnichat-thread', { t: orgId, d: { c: channel, id: chatId, n: limit } }),
    { ttl: '2m', swr: '30s', tags: [...messageTags(orgId)] },
    () => listMessages(orgId, { channel, chatId, limit }),
  );
}

/**
 * Spec 168 S1: the WhatsApp page reads only its build channel's gateway, in both
 * stamped forms (ingest writes `legacy_server_id ?? id`, Hub sends the uuid), and
 * only the person's usable accounts. A new function pair: the dock and CRM reads
 * above stay unscoped and unchanged.
 */
export interface WhatsAppScope {
  gatewayId: string;
  serverId: string;
  /** The usable account set (FR-03), already narrowed to one account by a filter. */
  accounts: string[];
}

export type PageSendState = 'sent' | 'unknown' | 'refused' | 'pending';

export interface ScopedConversation {
  accountId: string;
  chatId: string;
  direction: 'inbound' | 'outbound';
  content: string | null;
  occurredAt: number | null;
  senderName: string | null;
  senderHandle: string | null;
  sendState: PageSendState | null;
}

export interface ScopedThreadMessage {
  clientId: string;
  direction: 'inbound' | 'outbound';
  content: string | null;
  occurredAt: number | null;
  accountId: string;
  senderName: string | null;
  sendState: PageSendState | null;
}

/** Contract 1: the stored page state, `sent` for any other outbound row, `null` for inbound. */
function pageSendState(direction: string | null, stored: unknown): PageSendState | null {
  if (direction !== 'outbound') return null;
  return stored === 'unknown' || stored === 'refused' || stored === 'pending' ? stored : 'sent';
}

const inList = (values: string[]) =>
  sql.join(
    values.map((v) => sql`${v}`),
    sql`, `,
  );

interface ScopedConversationRow {
  account_id: string;
  chat_id: string;
  occurred_at: unknown;
  direction: string | null;
  content: string | null;
  send_state: string | null;
  sender_name: string | null;
  sender_handle: string | null;
}

async function loadScopedWhatsAppConversations(
  orgId: string,
  scope: WhatsAppScope,
  limit: number,
  offset: number,
): Promise<ScopedConversation[]> {
  const gw = sql`(${scope.gatewayId}, ${scope.serverId})`;
  return withOrg(orgId, async (tx) => {
    const rows = (await tx.execute(sql`
      with threads as (
        select account_id, chat_id, max(occurred_at) as last_at
        from messages m
        where m.org_id = ${orgId}
          and m.channel = 'whatsapp'
          and m.gateway_id in ${gw}
          and m.account_id in (${inList(scope.accounts)})
          and m.chat_id is not null
          and m.is_group is not true
        group by account_id, chat_id
        order by max(occurred_at) desc nulls last
        limit ${Math.min(limit, 100)} offset ${Math.max(offset, 0)}
      )
      select t.account_id, t.chat_id, t.last_at as occurred_at,
             l.direction, l.content, l.send_state,
             n.sender_name, n.sender_handle
      from threads t
      left join lateral (
        select direction, content, metadata->>'sendState' as send_state
        from messages m
        where m.org_id = ${orgId} and m.channel = 'whatsapp'
          and m.account_id = t.account_id and m.chat_id = t.chat_id
          and m.gateway_id in ${gw}
          and m.is_group is not true
          and m.content is not null and m.content <> ''
        order by m.occurred_at desc nulls last limit 1
      ) l on true
      left join lateral (
        select sender_name, sender_handle
        from messages m
        where m.org_id = ${orgId} and m.channel = 'whatsapp'
          and m.account_id = t.account_id and m.chat_id = t.chat_id
          and m.gateway_id in ${gw}
          and m.is_group is not true
          and m.direction = 'inbound' and m.sender_name is not null
        order by m.occurred_at desc nulls last limit 1
      ) n on true
      order by t.last_at desc nulls last
    `)) as unknown as ScopedConversationRow[];
    return rows.map((r) => {
      const direction = r.direction === 'outbound' ? 'outbound' : 'inbound';
      return {
        accountId: r.account_id,
        chatId: r.chat_id,
        direction,
        content: r.content,
        occurredAt: toTimestampMs(r.occurred_at),
        senderName: r.sender_name,
        senderHandle: r.sender_handle,
        sendState: r.direction ? pageSendState(direction, r.send_state) : null,
      };
    });
  });
}

/** Spec 168 FR-02: the page's conversation list, scoped to (gateway, usable accounts). */
export async function listScopedWhatsAppConversations(
  orgId: string,
  scope: WhatsAppScope,
  limit = 25,
  offset = 0,
  { fresh = false } = {},
): Promise<ScopedConversation[]> {
  if (!scope.accounts.length) return [];
  if (fresh) return loadScopedWhatsAppConversations(orgId, scope, limit, offset);
  return cached(
    keys.hub('wa-convos', {
      t: orgId,
      d: { g: scope.gatewayId, a: [...scope.accounts].sort().join(','), n: limit, o: offset },
    }),
    { ttl: '2m', swr: '30s', tags: [...messageTags(orgId)] },
    () => loadScopedWhatsAppConversations(orgId, scope, limit, offset),
  );
}

async function loadScopedWhatsAppThread(
  orgId: string,
  scope: WhatsAppScope,
  accountId: string,
  chatId: string,
  limit: number,
): Promise<ScopedThreadMessage[]> {
  return withOrg(orgId, async (tx) => {
    const rows = (await tx.execute(sql`
      select client_id, direction, content, occurred_at, account_id, sender_name,
             metadata->>'sendState' as send_state
      from messages m
      where m.org_id = ${orgId} and m.channel = 'whatsapp'
        and m.account_id = ${accountId} and m.chat_id = ${chatId}
        and m.gateway_id in (${scope.gatewayId}, ${scope.serverId})
        and m.is_group is not true
      order by m.occurred_at desc nulls last
      limit ${Math.min(limit, 200)}
    `)) as unknown as Array<{
      client_id: string;
      direction: string;
      content: string | null;
      occurred_at: unknown;
      account_id: string;
      sender_name: string | null;
      send_state: string | null;
    }>;
    return rows.map((r) => {
      const direction = r.direction === 'outbound' ? 'outbound' : 'inbound';
      return {
        clientId: r.client_id,
        direction,
        content: r.content,
        occurredAt: toTimestampMs(r.occurred_at),
        accountId: r.account_id,
        senderName: r.sender_name,
        sendState: pageSendState(direction, r.send_state),
      };
    });
  });
}

/** Spec 168 FR-02: one chat of one account on the page's gateway, newest first. */
export async function listScopedWhatsAppThread(
  orgId: string,
  scope: WhatsAppScope,
  accountId: string,
  chatId: string,
  limit = 60,
  { fresh = false } = {},
): Promise<ScopedThreadMessage[]> {
  if (fresh) return loadScopedWhatsAppThread(orgId, scope, accountId, chatId, limit);
  return cached(
    keys.hub('wa-thread', {
      t: orgId,
      d: { g: scope.gatewayId, a: accountId, id: chatId, n: limit },
    }),
    { ttl: '2m', swr: '30s', tags: [...messageTags(orgId)] },
    () => loadScopedWhatsAppThread(orgId, scope, accountId, chatId, limit),
  );
}
