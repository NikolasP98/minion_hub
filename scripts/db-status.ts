#!/usr/bin/env bun
/**
 * Read-only migration status by ledger version. Historical collisions are
 * ambiguous and never reported as applied files. Requires SUPABASE_DB_URL.
 */
import postgres from 'postgres';
import { readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectMigrationVersions } from './db-migration-versions';

const MIGRATIONS_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'supabase',
  'migrations',
);

const url = process.env.SUPABASE_DB_URL;
if (!url) {
  console.error('db:status FAILED — SUPABASE_DB_URL is not set');
  process.exit(1);
}

const versions = inspectMigrationVersions(readdirSync(MIGRATIONS_DIR));

const sql = postgres(url, { prepare: false, max: 1, onnotice: () => {} });
try {
  const rows = await sql<{ version: string }[]>`select version from public.hub_migrations`.catch(
    () => [] as { version: string }[],
  );
  const applied = new Set(rows.map((r) => r.version));
  let pending = 0;
  for (const [version, files] of versions) {
    const recorded = applied.has(version);
    if (files.length > 1) {
      console.log(
        `  LEGACY   ${version} (${recorded ? 'recorded' : 'PENDING'}): ${files.join(', ')}. ` +
          'The ledger cannot attest which file ran.',
      );
    } else if (recorded) {
      console.log(`  applied  ${files[0]}`);
    } else {
      console.log(`  PENDING  ${files[0]}`);
    }
    if (!recorded) pending++;
  }
  console.log(`— ${pending} pending migration versions`);
} finally {
  await sql.end({ timeout: 5 });
}
