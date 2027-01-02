#!/usr/bin/env bun
/**
 * Hub-owned Postgres migration runner.
 *
 * Applies pending files from supabase/migrations/*.sql, tracked in hub's OWN
 * `hub_migrations` ledger — deliberately independent of the shared, root-owned
 * `supabase_migrations.schema_migrations` table (this Supabase DB is shared with
 * the meta-repo project, so `supabase migration up` refuses to run from hub's
 * partial dir: LegacyMigrationMissingLocalError). See
 * specs/2026-07-07-hub-db-migration-pipeline.md.
 *
 * Gate for the Vercel PRODUCTION build (vercel-build = db:migrate && build): a
 * failed migration aborts the build, so the prior deploy stays live and code
 * never ships ahead of its schema. Preview/branch builds and local `bun run
 * build` SKIP (guard below).
 *
 * Uses hub's own postgres.js driver (no psql binary — Vercel's build image has
 * none). Each file applies + records atomically in ONE transaction under a
 * pg_advisory_xact_lock with a re-check inside the lock, so concurrent prod
 * builds are fully race-safe (works on the transaction pooler via prepare:false).
 *
 * Manual apply:  FORCE_DB_MIGRATE=1 SUPABASE_DB_URL=... bun run db:migrate
 * Show status:   bun run db:status
 */
import postgres from 'postgres';
import { applyHubMigration } from './db-migrate-core';
import { inspectMigrationVersions, warnLegacyVersions } from './db-migration-versions';
import { readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const MIGRATIONS_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'supabase',
  'migrations',
);

// ── guard: only touch prod on a production build or an explicit manual run ──
if (process.env.VERCEL_ENV !== 'production' && process.env.FORCE_DB_MIGRATE !== '1') {
  console.log(
    `db:migrate skipped — VERCEL_ENV='${process.env.VERCEL_ENV ?? 'unset'}' (set FORCE_DB_MIGRATE=1 to override)`,
  );
  process.exit(0);
}
const url = process.env.SUPABASE_DB_URL;
if (!url) {
  console.error('db:migrate FAILED — SUPABASE_DB_URL is not set in this environment');
  process.exit(1);
}

// Validate the whole checkout before opening any database connection.
const versions = inspectMigrationVersions(readdirSync(MIGRATIONS_DIR));
warnLegacyVersions(versions);

const sql = postgres(url, { prepare: false, max: 1, onnotice: () => {} });
try {
  await sql`create table if not exists public.hub_migrations (version text primary key, applied_at timestamptz not null default now())`;
  const rows = await sql<{ version: string }[]>`select version from public.hub_migrations`;
  const applied = new Set(rows.map((r) => r.version));

  let count = 0;
  for (const [ver, [file]] of versions) {
    if (applied.has(ver)) continue;
    const body = readFileSync(join(MIGRATIONS_DIR, file), 'utf8');
    console.log(`db:migrate — applying ${ver} (${file})…`);
    await applyHubMigration(sql, { version: ver, body });
    count++;
  }
  console.log(`db:migrate — done (${count} applied).`);
} catch (err) {
  if (process.argv.includes('--qa-structured-error')) {
    console.error('db:migrate FAILED during disposable replay');
    if (err instanceof postgres.PostgresError && /^[0-9A-Z]{5}$/.test(err.code)) {
      console.error(`HUB_QA_MIGRATION_SQLSTATE=${err.code}`);
    }
  } else {
    console.error('db:migrate FAILED —', err instanceof Error ? err.message : err);
  }
  process.exitCode = 1;
} finally {
  await sql.end({ timeout: 5 });
}
