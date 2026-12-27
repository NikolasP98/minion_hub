/**
 * ONE-TIME cleanup (meta spec 207, Noise 3): delete the connector audit rows that record no
 * change. The owner said yes "with a dry-run report first" (17 Dec 2026): run --dry-run,
 * send the report, and run --apply only after the owner's go.
 *
 *   bun --no-env-file scripts/ops/audit-repeat-cleanup.ts --target <ref> --before <ISO> --dry-run
 *   bun --no-env-file scripts/ops/audit-repeat-cleanup.ts --target <ref> --before <ISO> --apply
 *
 * --before (required) is the deploy time of the no-op fix (hub #880). Only rows with
 * occurred_at < --before are read or deleted, so a real change logged after the fix (a value
 * restored to what it was two rows back) is never mistaken for a repeat. A future time is refused.
 *
 * Reads SUPABASE_DB_URL and refuses a URL that does not name --target (same check as
 * hub-db-slim.ts). Names resolve through search_path = public, set first. --dry-run (the default) runs in a READ ONLY transaction and prints only
 * counts and stored sizes, never row content.
 *
 * A REPEAT row, exactly:
 *   - doc_audit_log, ref_type 'fin_invoice', op 'update', actor_id null;
 *   - actor_name and field are ('connector:sunat-sire', 'sourceOverlays.sunat-sire') (the SUNAT
 *     overlay on a SUSII invoice), or ('connector:sunat-sire' | 'connector:susii', 'total') (the
 *     upsert of an invoice the connector owns): the connector writers in finance.service.ts;
 *   - changes is a one-element array whose 'old' is JSON null (the connectors never read the
 *     old value, so the row carries only the new one);
 *   - occurred_at < --before;
 *   - the previous such row for the same org, invoice, connector and field (ordered by
 *     occurred_at, id) carries the same 'new' value. So the value did not change.
 * Kept: the first row of each invoice/connector/field and every row whose value differs from
 * the one before it (each real change), creates, and everything else in the table. Deleting a
 * repeat never turns another row into a repeat or a non-repeat, so a second --apply deletes 0.
 *
 * --apply: collects the repeat ids once, deletes them in batches of 2,000 (one transaction
 * each, 60 s statement timeout), then VACUUM (ANALYZE) doc_audit_log so the space is reused.
 * Returning the space to the disk needs VACUUM FULL, which locks every audit write while it
 * runs; that is a separate owner call.
 */
import postgres from 'postgres';
import { sessionUrl } from './hub-db-slim';

export function parseArgs(argv: string[]) {
  const out = { target: '', before: '', apply: false };
  const seen = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (seen.has(arg)) throw new Error(`${arg} given twice`);
    seen.add(arg);
    if (arg === '--target') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new Error('--target needs a project ref');
      out.target = value;
    } else if (arg === '--before') {
      const value = argv[++i];
      const at = value ? Date.parse(value) : Number.NaN;
      if (Number.isNaN(at))
        throw new Error('--before needs an ISO time, e.g. 2026-12-17T12:00:00Z');
      if (at > Date.now()) throw new Error('--before must not be in the future');
      out.before = new Date(at).toISOString();
    } else if (arg === '--apply') out.apply = true;
    else if (arg !== '--dry-run') throw new Error(`Unknown argument: ${arg}`);
  }
  if (!out.target) throw new Error('--target <project ref> is required');
  if (!out.before) throw new Error('--before <ISO time of the fix deploy> is required');
  if (out.apply && seen.has('--dry-run')) throw new Error('Choose --dry-run or --apply');
  return out;
}

/** Every repeat row's id, class and stored size; $1 = the --before cutoff. See the file header. */
export const REPEATS = `
  select id, ref_type, op, actor_name, month, bytes from (
    select a.id, a.ref_type, a.op, a.actor_name,
           to_char(a.occurred_at at time zone 'America/Lima', 'YYYY-MM') as month,
           pg_column_size(a.*) as bytes,
           a.changes -> 0 -> 'new' as new_value,
           lag(a.changes -> 0 -> 'new') over w as previous_value,
           row_number() over w as n
      from doc_audit_log a
     where a.ref_type = 'fin_invoice' and a.op = 'update' and a.actor_id is null
       and jsonb_typeof(a.changes) = 'array' and jsonb_array_length(a.changes) = 1
       and a.changes -> 0 -> 'old' = 'null'::jsonb
       and a.occurred_at < $1::timestamptz
       and (a.actor_name, a.changes -> 0 ->> 'field') in
           (('connector:sunat-sire', 'sourceOverlays.sunat-sire'), ('connector:sunat-sire', 'total'),
            ('connector:susii', 'total'))
    window w as (partition by a.org_id, a.ref_id, a.actor_name, a.changes -> 0 ->> 'field'
                 order by a.occurred_at, a.id)
  ) t
  where n > 1 and new_value is not distinct from previous_value`;

type Sql = postgres.Sql | postgres.TransactionSql;
const MB = 1024 * 1024;
const mb = (bytes: number) => `${(bytes / MB).toFixed(1)} MB`;

export async function report(sql: Sql, before: string) {
  const classes = await sql.unsafe<
    {
      ref_type: string;
      op: string;
      actor_name: string;
      month: string;
      rows: number;
      bytes: number;
    }[]
  >(
    `select ref_type, op, actor_name, month, count(*)::int as rows, sum(bytes)::bigint as bytes
       from (${REPEATS}) r group by 1, 2, 3, 4 order by 3, 4`,
    [before],
  );
  const [table] = await sql.unsafe<{ rows: number; total: number }[]>(
    `select (select count(*) from doc_audit_log)::int as rows,
            pg_total_relation_size('doc_audit_log'::regclass)::bigint as total`,
  );
  return {
    classes: classes.map((c) => ({ ...c, bytes: Number(c.bytes) })),
    rows: classes.reduce((sum, c) => sum + c.rows, 0),
    bytes: classes.reduce((sum, c) => sum + Number(c.bytes), 0),
    tableRows: table!.rows,
    tableBytes: Number(table!.total),
  };
}

export async function deleteRepeats(
  sql: postgres.Sql,
  before: string,
  batchSize = 2000,
): Promise<number> {
  // CREATE TABLE AS takes no bind parameters; INSERT ... SELECT does.
  await sql.unsafe(`create temp table audit_repeat_ids (id uuid primary key)`);
  await sql.unsafe(`insert into audit_repeat_ids select id from (${REPEATS}) r`, [before]);
  let deleted = 0;
  try {
    for (;;) {
      const rows = await sql.begin(async (tx) => {
        await tx.unsafe(`set local statement_timeout = '60s'`);
        return tx.unsafe(
          `with batch as (delete from audit_repeat_ids where id in
             (select id from audit_repeat_ids limit ${Number(batchSize)}) returning id)
           delete from doc_audit_log d using batch where d.id = batch.id returning d.id`,
        );
      });
      deleted += rows.length;
      const [{ left }] = await sql.unsafe<{ left: number }[]>(
        `select count(*)::int as left from audit_repeat_ids`,
      );
      if (left === 0) break;
    }
  } finally {
    await sql.unsafe(`drop table if exists audit_repeat_ids`);
  }
  return deleted;
}

function print(label: string, plan: Awaited<ReturnType<typeof report>>) {
  console.log(`\n${label}`);
  console.log('  ref_type     op      connector              month     rows      stored');
  for (const c of plan.classes)
    console.log(
      `  ${c.ref_type.padEnd(12)} ${c.op.padEnd(7)} ${c.actor_name.padEnd(22)} ${c.month}  ` +
        `${String(c.rows).padStart(7)}  ${mb(c.bytes).padStart(9)}`,
    );
  console.log(`  total repeat rows ${plan.rows}, ${mb(plan.bytes)} stored`);
  console.log(`  doc_audit_log now ${plan.tableRows} rows, ${mb(plan.tableBytes)} with indexes`);
}

async function main(argv: string[]) {
  const { apply, target, before } = parseArgs(argv);
  const raw = process.env.SUPABASE_DB_URL;
  if (!raw) throw new Error('SUPABASE_DB_URL is required');
  const url = sessionUrl(raw, target);
  console.log(
    `target ${url.hostname}:${url.port}${url.pathname} (${apply ? 'APPLY' : 'dry run'}), rows before ${before}`,
  );
  const sql = postgres(url.href, { max: 1, prepare: false, onnotice: () => undefined });
  try {
    // One session (session port): the names below resolve to public only.
    await sql.unsafe(`set search_path = public`);
    if (!apply) {
      await sql.begin('read only', async (tx) => {
        await tx.unsafe(`set local statement_timeout = '300s'`);
        print('would delete (stored, compressed bytes)', await report(tx, before));
      });
      return;
    }
    print('before', await report(sql, before));
    const started = Date.now();
    const deleted = await deleteRepeats(sql, before);
    console.log(`\ndeleted ${deleted} rows in ${((Date.now() - started) / 1000).toFixed(0)} s`);
    await sql.unsafe(`set statement_timeout = 0`);
    await sql.unsafe(`vacuum (analyze) doc_audit_log`);
    print('after (a second --apply deletes 0)', await report(sql, before));
  } finally {
    await sql.end({ timeout: 5 });
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
