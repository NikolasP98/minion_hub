/**
 * ONE-TIME night cleanup (meta spec 206): give the hub database back the space held by
 * finished job payloads, then rewrite the tables so the space is released.
 *
 *   bun --no-env-file scripts/ops/hub-db-slim.ts --target <project ref> --dry-run
 *   bun --no-env-file scripts/ops/hub-db-slim.ts --target <project ref> --apply
 *       [--skip-vacuum-knowledge-chunks]
 *
 * Any other argument is an error. Reads SUPABASE_DB_URL. Refuses to run unless --target is
 * a 20-letter project ref and both the URL's host and user name that project: a
 * `postgres.<ref>` user on a Supabase pooler host, or a `db.<ref>.supabase.co` host with
 * user `postgres` or `postgres.<ref>`. A loopback test database is accepted only with
 * --target set to that same loopback host. A Supabase pooler URL is switched to its
 * session port (5432): VACUUM and a read-only transaction need one server session.
 *
 * --dry-run (the default) runs inside a READ ONLY transaction and prints only counts and
 * sizes. --apply:
 *   1. blanks finished job payloads through the same retention path as the retention
 *      tick (`job-payload-retention.ts`): batches of 200 rows, 60 s statement timeout;
 *   1b. clears the in-table vector copy (`knowledge_chunks.embedding`) only of chunks the
 *      active Qdrant generation holds at their current content, as the Qdrant worker's ack
 *      does; unconfirmed chunks keep theirs. Order: apply migration 20261217150000, deploy
 *      build B (hub #875), then --apply. Hub code older than build B writes the cleared vectors
 *      back on its next business corpus run (wasted work, no data loss). The script can only
 *      check the migration, not the deployed build: it refuses without the migration, and the
 *      operator confirms the deploy (meta proposals/2026-12-17-hub-db-slim-open-ends.md §1);
 *   2. VACUUM FULL job_effect_pages, job_effect_batches, knowledge_chunks, one table per
 *      statement. Each holds ACCESS EXCLUSIVE on its table for the whole rewrite: every
 *      read and write of that table waits until it ends (for knowledge_chunks, brain search
 *      and corpus writes). lock_timeout 15 s only bounds the wait for the lock; while it
 *      waits, new app queries on that table queue behind it for up to those 15 s.
 *      --skip-vacuum-knowledge-chunks leaves knowledge_chunks out (its freed vector space is
 *      then reused by later writes instead of returned);
 *   3. prints rows changed and table sizes before and after.
 * Idempotent: a second --apply changes 0 rows (the VACUUM step still runs).
 */
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { sql } from 'drizzle-orm';
import {
  clearQdrantConfirmedVectors,
  pruneFinishedJobPayloads,
  type RetentionDb,
} from '../../src/server/services/job-payload-retention';

export const TABLES = ['job_effect_pages', 'job_effect_batches', 'knowledge_chunks'] as const;
export function vacuumTables(skipChunksVacuum: boolean): string[] {
  return TABLES.filter((table) => table !== 'knowledge_chunks' || !skipChunksVacuum);
}

export function parseArgs(argv: string[]) {
  const out = { target: '', apply: false, skipChunksVacuum: false };
  const seen = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (seen.has(arg)) throw new Error(`${arg} given twice`);
    seen.add(arg);
    if (arg === '--target') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new Error('--target needs a project ref');
      out.target = value;
    } else if (arg === '--apply') out.apply = true;
    else if (arg === '--dry-run') continue;
    else if (arg === '--skip-vacuum-knowledge-chunks') out.skipChunksVacuum = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!out.target) throw new Error('--target <project ref> is required');
  if (out.apply && seen.has('--dry-run')) throw new Error('Choose --dry-run or --apply');
  return out;
}
const MB = 1024 * 1024;
const mb = (bytes: number) => `${(bytes / MB).toFixed(1)} MB`;

const LOOPBACK = new Set(['127.0.0.1', 'localhost']);
export function sessionUrl(raw: string, target: string): URL {
  const url = new URL(raw);
  const user = decodeURIComponent(url.username);
  const host = url.hostname;
  const pooler = host.endsWith('.pooler.supabase.com');
  const matches = LOOPBACK.has(target)
    ? host === target
    : /^[a-z]{20}$/.test(target) &&
      (pooler
        ? user === `postgres.${target}`
        : host === `db.${target}.supabase.co` &&
          (user === 'postgres' || user === `postgres.${target}`));
  if (!matches) throw new Error('SUPABASE_DB_URL does not match --target');
  if (url.hostname.endsWith('pooler.supabase.com')) url.port = '5432';
  return url;
}

type Exec = { execute(query: ReturnType<typeof sql>): PromiseLike<unknown> };
async function sizes(db: Exec) {
  const rows = [
    ...((await db.execute(sql`select c.relname as table, pg_total_relation_size(c.oid)::bigint as total,
      coalesce(pg_total_relation_size(nullif(c.reltoastrelid, 0)), 0)::bigint as toast
      from pg_class c where c.relnamespace = 'public'::regnamespace
        and c.relname in ('job_effect_pages','job_effect_batches','knowledge_chunks') order by 1`)) as Iterable<{
      table: string;
      total: string | number;
      toast: string | number;
    }>),
  ];
  return Object.fromEntries(
    rows.map((r) => [r.table, { total: Number(r.total), toast: Number(r.toast) }]),
  );
}
const NO_MIGRATION =
  'migration 20261217150000 is not applied: apply it and deploy build B (hub #875) before clearing vectors';
async function hasQdrantGeneration(db: Exec) {
  const [row] = [
    ...((await db.execute(
      sql`select to_regprocedure('public.brain_vector_app_qdrant_generation()') is not null as ready`,
    )) as Iterable<{ ready: boolean }>),
  ];
  return Boolean(row?.ready);
}
function printSizes(label: string, value: Awaited<ReturnType<typeof sizes>>) {
  console.log(`\n${label}`);
  for (const table of TABLES) {
    const size = value[table];
    if (size)
      console.log(
        `  ${table.padEnd(20)} ${mb(size.total).padStart(12)}  (toast ${mb(size.toast)})`,
      );
  }
}

async function main(argv: string[]) {
  const { apply, target, skipChunksVacuum } = parseArgs(argv);
  const raw = process.env.SUPABASE_DB_URL;
  if (!raw) throw new Error('SUPABASE_DB_URL is required');
  const url = sessionUrl(raw, target);
  console.log(`target ${url.hostname}:${url.port}${url.pathname} (${apply ? 'APPLY' : 'dry run'})`);
  const client = postgres(url.href, { max: 1, prepare: false, onnotice: () => undefined });
  const db = drizzle(client);
  try {
    if (!apply) {
      await db.transaction(
        async (tx) => {
          await tx.execute(sql`set local statement_timeout = '120s'`);
          printSizes('table sizes now', await sizes(tx));
          const plan = await pruneFinishedJobPayloads(tx as unknown as RetentionDb);
          console.log('\nwould change (sizes are stored, compressed bytes)');
          console.log(
            `  job_effect_pages    ${plan.pages.rows} rows   ${mb(plan.pages.bytes)} of payload`,
          );
          console.log(
            `  job_effect_batches  ${plan.batches.rows} rows   ${mb(plan.batches.bytes)} of payload` +
              `   (kept, still reusable: ${plan.batches.keptReusable})`,
          );
          if (!(await hasQdrantGeneration(tx))) {
            console.log(`  knowledge_chunks    skipped: ${NO_MIGRATION}`);
            return;
          }
          const vectors = await clearQdrantConfirmedVectors(tx as unknown as RetentionDb);
          console.log(
            `  knowledge_chunks    ${vectors.rows} rows   ${mb(vectors.bytes)} of old vectors` +
              `   (kept, not confirmed in Qdrant: ${vectors.keptUnconfirmed})`,
          );
        },
        { accessMode: 'read only' },
      );
      return;
    }
    if (!(await hasQdrantGeneration(db))) throw new Error(NO_MIGRATION);
    const before = await sizes(db);
    printSizes('table sizes before', before);
    const result = await pruneFinishedJobPayloads(db as unknown as RetentionDb, { apply: true });
    console.log('\nchanged');
    console.log(
      `  job_effect_pages    ${result.pages.rows} rows   ${mb(result.pages.bytes)} of payload blanked`,
    );
    console.log(
      `  job_effect_batches  ${result.batches.rows} rows   ${mb(result.batches.bytes)} of payload pruned`,
    );
    const vectors = await clearQdrantConfirmedVectors(db as unknown as RetentionDb, {
      apply: true,
    });
    console.log(
      `  knowledge_chunks    ${vectors.rows} rows   ${mb(vectors.bytes)} of old vectors cleared` +
        `   (kept, not confirmed: ${vectors.keptUnconfirmed})`,
    );
    for (const table of vacuumTables(skipChunksVacuum)) {
      const started = Date.now();
      await client.unsafe(`set lock_timeout = '15s'; set statement_timeout = 0`);
      await client.unsafe(`vacuum (full, analyze) public.${table}`);
      console.log(`  vacuum full ${table}: ${((Date.now() - started) / 1000).toFixed(1)} s`);
    }
    const after = await sizes(db);
    printSizes('table sizes after', after);
    for (const table of TABLES)
      console.log(
        `  freed ${table}: ${mb((before[table]?.total ?? 0) - (after[table]?.total ?? 0))}`,
      );
  } finally {
    await client.end({ timeout: 5 });
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
