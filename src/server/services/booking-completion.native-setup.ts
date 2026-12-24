import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import {
  assertOperatorNativeAuthFixture,
  installOperatorNativeAuthFixture,
  type OwnedChildIdentity,
} from '../test-utils/operator-native-auth-fixture';
import {
  applyMigrationsAfterBaseline,
  openCorrectionNativeChild,
} from './stock-corrections.native-setup';

/**
 * Native-only helper (not a test) for booking-completion.sql.integration.test.ts.
 * CI's qa-native lane (loopback MINION_QC_DATABASE_URL) reuses the correction child as is.
 * A local Unix-socket-only cluster (BOOKING_COMPLETION_PG_SOCKET_DIR) without pgvector gets the
 * same baseline with the unrelated `vector(1536)` embedding columns stored as real[] and their
 * ANN indexes skipped; no table this suite touches uses them.
 */
const ROOT = join(import.meta.dirname, '../../..');
const CHILD_MARKER = 'minion-360-disposable:v1';

export interface CompletionNativeChild {
  owner: postgres.Sql;
  /** A new single-connection client on the child (one per independent backend). */
  connect(options?: { prepare?: boolean }): postgres.Sql;
  close(): Promise<void>;
}

const clientOpts = { max: 1, prepare: false, onnotice: () => undefined } as const;

export async function openCompletionNativeChild(): Promise<CompletionNativeChild> {
  const socketDir = process.env.BOOKING_COMPLETION_PG_SOCKET_DIR;
  if (!socketDir) {
    const child = await openCorrectionNativeChild();
    return {
      owner: child.owner,
      connect: (options) => postgres(child.url.href, { ...clientOpts, ...options }),
      close: () => child.close(),
    };
  }
  const port = Number(process.env.BOOKING_COMPLETION_PG_PORT ?? 5432);
  const at = (database: string, options?: { prepare?: boolean }) =>
    postgres({ host: socketDir, port, database, username: 'minion_qc', ...clientOpts, ...options });
  const controller = at('postgres');
  const name = `minion_qc_faces_completion_${randomBytes(16).toString('hex')}`;
  await controller.unsafe(`CREATE DATABASE ${name}`);
  await controller.unsafe(`COMMENT ON DATABASE ${name} IS '${CHILD_MARKER}'`);
  const owner = at(name);
  const close = async () => {
    await owner.end({ timeout: 5 }).catch(() => undefined);
    await controller.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => undefined);
    await controller.end({ timeout: 5 });
  };
  try {
    const identity: OwnedChildIdentity = { name, marker: CHILD_MARKER, prefix: 'completion' };
    await installOperatorNativeAuthFixture(owner, identity);
    // Cluster roles a Supabase image ships with; app_ledger is the RLS role withOrgCore assumes.
    for (const [role, attrs] of [
      ['supabase_admin', 'SUPERUSER NOLOGIN'],
      ['anon', 'NOLOGIN'],
      ['authenticated', 'NOLOGIN'],
      ['app_ledger', 'NOLOGIN'],
    ]) {
      const [found] = await owner`select 1 from pg_roles where rolname = ${role}`;
      if (!found) await owner.unsafe(`CREATE ROLE ${role} ${attrs}`);
    }
    await owner.unsafe('CREATE EXTENSION IF NOT EXISTS pg_trgm');
    const baseline = readFileSync(join(ROOT, 'supabase/qa/baseline/schema.sql'), 'utf8')
      .replace(/^CREATE SCHEMA public;$/m, 'CREATE SCHEMA IF NOT EXISTS public;')
      .replaceAll('public.vector(1536)', 'real[]')
      .replace(/^CREATE INDEX \S+ ON \S+ USING (hnsw|ivfflat) .*$/gm, '');
    const restore = spawnSync(
      process.env.BOOKING_COMPLETION_PSQL ?? 'psql',
      ['-X', '-v', 'ON_ERROR_STOP=1', '--single-transaction', '-h', socketDir, '-p', String(port)],
      {
        input: `SET ROLE supabase_admin;\n${baseline}\nRESET ROLE;\n`,
        encoding: 'utf8',
        timeout: 120_000,
        env: { PATH: process.env.PATH ?? '', PGUSER: 'minion_qc', PGDATABASE: name },
      },
    );
    if (restore.status !== 0)
      throw new Error(`baseline restore failed: ${(restore.stderr ?? '').slice(-1500)}`);
    await owner.unsafe('REASSIGN OWNED BY supabase_admin TO minion_qc');
    await owner.unsafe(`alter table public.organizations add column if not exists role_model text not null default 'legacy',
      add column if not exists default_role_key text;
      alter table public.profiles add column if not exists deletion_pending boolean not null default false`);
    await assertOperatorNativeAuthFixture(owner, identity);
    await applyMigrationsAfterBaseline(owner);
    // The queue is exercised by prospective stock admission. Its existing
    // 20261023010000 runtime column postdates this schema-only baseline;
    // unrelated Pulse tables/providers are outside this native fixture.
    await owner.unsafe(
      'alter table public.bg_jobs add column if not exists next_attempt_at bigint',
    );
    await owner.unsafe(`alter table public.doc_audit_log
      add column if not exists simulation_role_key text,
      add column if not exists simulation_generation uuid`);
    return { owner, connect: (options) => at(name, options), close };
  } catch (error) {
    await close();
    throw error;
  }
}
