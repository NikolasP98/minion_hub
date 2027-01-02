#!/usr/bin/env bun
// Run against the workflow's disposable database at the tested PR merge commit.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { inspectMigrationVersions } from '../db-migration-versions';
import { validateQaDatabaseUrl } from './qa-database-guard';

const root = join(import.meta.dir, '..', '..');
const additions = new Set(
  execFileSync(
    'git',
    [
      'diff',
      '--no-renames',
      '--name-only',
      '--diff-filter=A',
      '-z',
      'HEAD^1',
      'HEAD',
      '--',
      ':(glob)supabase/migrations/*.sql',
    ],
    { cwd: root, encoding: 'utf8' },
  )
    .split('\0')
    .filter(Boolean)
    .map((path) => basename(path)),
);
const versions = inspectMigrationVersions(readdirSync(join(root, 'supabase', 'migrations')));
const expected = new Map<string, string>();
for (const [version, files] of versions) {
  if (!files.some((file) => additions.has(file))) continue;
  assert.equal(
    files.length,
    1,
    `An added migration shares version ${version}: ${files.join(', ')}`,
  );
  expected.set(version, files[0]);
}
assert.equal(
  expected.size,
  additions.size,
  'An added SQL file is missing from the replay checkout',
);

const url = validateQaDatabaseUrl(process.env.SUPABASE_DB_URL, { allowPort: true });
assert(
  url.hostname === '127.0.0.1' &&
    url.port &&
    url.pathname === '/postgres' &&
    !url.search &&
    !url.hash,
  'Use the disposable Supabase PostgreSQL URL without connection overrides',
);
// Observe the ledger independently of the candidate runner's patched driver.
function readPostgres(query: string): string {
  return execFileSync('psql', ['-XAt', '-v', 'ON_ERROR_STOP=1', '-c', query], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      PGHOST: url.hostname,
      PGPORT: url.port,
      PGDATABASE: 'postgres',
      PGUSER: decodeURIComponent(url.username),
      PGPASSWORD: decodeURIComponent(url.password),
    },
  }).trim();
}

assert.equal(
  readPostgres(
    "select shobj_description(oid, 'pg_database') from pg_database where datname = current_database()",
  ),
  'minion-hub-qa:v1',
  'Expected a bootstrapped disposable Hub database',
);

const readLedger = () =>
  new Set<string>(
    JSON.parse(
      readPostgres("select coalesce(json_agg(version), '[]'::json) from public.hub_migrations"),
    ),
  );
const before = readLedger();
for (const [version, file] of expected) {
  assert(
    !before.has(version),
    `Added migration ${file} uses version ${version}, already recorded before replay`,
  );
}

// The workflow owns this database. The existing runner is its only migration writer here.
const replay = Bun.spawn(
  [process.execPath, '--no-env-file', 'scripts/db-migrate.ts', '--qa-structured-error'],
  {
    cwd: root,
    env: { PATH: process.env.PATH, SUPABASE_DB_URL: url.href, FORCE_DB_MIGRATE: '1' },
    stdout: 'inherit',
    stderr: 'inherit',
  },
);
assert.equal(await replay.exited, 0, 'Disposable candidate migration replay failed');

const after = readLedger();
for (const [version, file] of expected) {
  assert(after.has(version), `Added migration ${file} was not recorded during replay`);
  console.log(`Candidate migration ${file} was recorded during replay.`);
}
console.log(`Verified replay receipts for ${expected.size} added migration(s).`);
