/**
 * Meta spec 206: blank the large payloads of finished background jobs.
 *
 * A published job page keeps a receipt row but its `completion` becomes
 * `{"retained": true}`; a received embedding batch becomes `pruned` (`result` NULL)
 * once no future page can reuse its vectors. The database guards
 * (20261217140000_job_effect_payload_retention.sql) allow exactly these two updates,
 * only under the `app.job_effect_retention` label and only 30 days after the job
 * ended; the selections below mirror them so a batch never trips a guard.
 *
 * Dry run by default (counts and sizes only). Plain module with no `$server` imports:
 * the retention tick and the night cleanup script (`scripts/ops/hub-db-slim.ts`) share it.
 */
import { sql, type SQL } from 'drizzle-orm';
import { qdrantIndexedNow } from './knowledge-chunk-vectors';

export interface RetentionDb {
  transaction<T>(operation: (tx: RetentionExec) => Promise<T>): Promise<T>;
  execute(query: SQL): PromiseLike<unknown>;
}
interface RetentionExec {
  execute(query: SQL): PromiseLike<unknown>;
}
export interface JobPayloadRetentionResult {
  applied: boolean;
  pages: { rows: number; bytes: number };
  batches: { rows: number; bytes: number; keptReusable: number };
}

// Mirrors public.job_effect_retention_job_ended(); now() <= clock_timestamp(), so a row
// selected here is still eligible when the guard re-checks it.
const ENDED = (row: string, job: string) => sql`exists (select 1 from bg_jobs j
  where j.tenant_id = ${sql.raw(`${row}.tenant_id`)} and j.id = ${sql.raw(`${row}.${job}`)}
    and j.status in ('done','failed','cancelled')
    and coalesce(j.finished_at, j.updated_at) <= floor(extract(epoch from now() - interval '30 days') * 1000))`;
// pg_column_size reads the stored size without detoasting the payload.
const PAGES = sql`select p.id, pg_column_size(p.completion) as bytes from job_effect_pages p
  where p.state = 'published' and ${ENDED('p', 'job_id')}
    and pg_column_size(p.completion) > pg_column_size('{"retained":true}'::jsonb)`;
const REUSABLE = sql`exists (select 1 from job_effect_units u join job_effects h
  on h.tenant_id = u.tenant_id and h.id = u.head_id and h.kind = 'head'
  where u.tenant_id = b.tenant_id and u.batch_id = b.id and h.revision = u.revision)`;
const BATCHES = (reusable: boolean) => sql`select b.id, pg_column_size(b.result) as bytes
  from job_effect_batches b where b.state = 'received' and ${ENDED('b', 'dispatch_job_id')}
    and ${reusable ? REUSABLE : sql`not ${REUSABLE}`}`;

type Row = { id: string; bytes: number | string | null };
const rowsOf = (result: unknown) => [...(result as Iterable<Row>)];
const total = (rows: Row[]) => rows.reduce((sum, row) => sum + Number(row.bytes ?? 0), 0);

// Mirrors ack_brain_vector_job: only chunks the active Qdrant generation holds at their current
// content lose the in-table copy. Unconfirmed chunks keep theirs.
// TODO(handoff): ~26.4k FACES business chunks are not current in Qdrant and nothing is queued
// for them; why, and whether search misses them (meta proposals/2026-12-17-hub-db-slim-open-ends.md §2).
const CONFIRMED_VECTORS = sql`select c.id, pg_column_size(c.embedding) as bytes from knowledge_chunks c
  where c.embedding is not null and ${qdrantIndexedNow('c')}`;

async function inBatches(
  db: RetentionDb,
  select: SQL,
  update: (ids: SQL) => SQL,
  batchSize: number,
  maxBatches: number,
) {
  let rows = 0,
    bytes = 0;
  for (let batch = 0; batch < maxBatches; batch++) {
    const done = await db.transaction(async (tx) => {
      await tx.execute(sql`select set_config('app.job_effect_retention', 'v1', true),
        set_config('statement_timeout', '60s', true)`);
      const picked = rowsOf(
        await tx.execute(sql`${select} order by 1 limit ${batchSize} for update skip locked`),
      );
      if (!picked.length) return 0;
      const ids = sql.join(
        picked.map((row) => sql`${row.id}`),
        sql`, `,
      );
      const changed = rowsOf(await tx.execute(update(ids)));
      rows += changed.length;
      bytes += total(picked);
      return picked.length;
    });
    if (done < batchSize) break;
  }
  return { rows, bytes };
}

export async function pruneFinishedJobPayloads(
  db: RetentionDb,
  options: { apply?: boolean; batchSize?: number; maxBatches?: number } = {},
): Promise<JobPayloadRetentionResult> {
  const { apply = false, batchSize = 200, maxBatches = Number.POSITIVE_INFINITY } = options;
  const kept = rowsOf(await db.execute(BATCHES(true))).length;
  if (!apply) {
    const pages = rowsOf(await db.execute(PAGES));
    const batches = rowsOf(await db.execute(BATCHES(false)));
    return {
      applied: false,
      pages: { rows: pages.length, bytes: total(pages) },
      batches: { rows: batches.length, bytes: total(batches), keptReusable: kept },
    };
  }
  const pages = await inBatches(
    db,
    PAGES,
    (
      ids,
    ) => sql`update job_effect_pages set completion = '{"retained":true}'::jsonb, updated_at = now()
      where id in (${ids}) returning id`,
    batchSize,
    maxBatches,
  );
  const batches = await inBatches(
    db,
    BATCHES(false),
    (ids) => sql`update job_effect_batches set state = 'pruned', result = null, updated_at = now()
      where id in (${ids}) returning id`,
    batchSize,
    maxBatches,
  );
  return { applied: true, pages, batches: { ...batches, keptReusable: kept } };
}

export interface OldVectorResult {
  applied: boolean;
  rows: number;
  bytes: number;
  keptUnconfirmed: number;
}

/** Clear the in-table vector copy of chunks confirmed in the active Qdrant generation. */
export async function clearQdrantConfirmedVectors(
  db: RetentionDb,
  options: { apply?: boolean; batchSize?: number; maxBatches?: number } = {},
): Promise<OldVectorResult> {
  const { apply = false, batchSize = 200, maxBatches = Number.POSITIVE_INFINITY } = options;
  const kept = rowsOf(
    await db.execute(sql`select c.id from knowledge_chunks c
      where c.embedding is not null and not ${qdrantIndexedNow('c')}`),
  ).length;
  if (!apply) {
    const rows = rowsOf(await db.execute(CONFIRMED_VECTORS));
    return { applied: false, rows: rows.length, bytes: total(rows), keptUnconfirmed: kept };
  }
  const cleared = await inBatches(
    db,
    CONFIRMED_VECTORS,
    (ids) => sql`update knowledge_chunks c
      set embedding = null, embedding_model = null, updated_at = now()
      where c.id in (${ids}) and c.embedding is not null and ${qdrantIndexedNow('c')} returning c.id`,
    batchSize,
    maxBatches,
  );
  return { applied: true, ...cleared, keptUnconfirmed: kept };
}
