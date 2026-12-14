/**
 * Spec 204 step 2.1 I/O: the isolated candidate database and the private receipt store.
 * Every connection here goes to a destination that resolveDestination() already admitted;
 * the database marker is checked again after connecting. Driver errors are mapped to
 * bounded codes because their text can contain connection details.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import {
  CANDIDATE_MARKER,
  ShadowRefusal,
  type CandidateState,
  type ChannelValue,
  type ConnectionTarget,
  type NormalizedRecord,
  type Receipt,
  type ResolvedDestination,
  type RunMarker,
  type SourceExport,
  type StopGate,
  type WriteSummary,
} from './contract';

export type Connect = (target: ConnectionTarget) => postgres.Sql;

/**
 * Explicit host, port, database and user, so no PG* variable can redirect the connection.
 * An empty password still falls back to PGPASSWORD, and PGTARGETSESSIONATTRS still applies;
 * neither can change which server or database is opened.
 */
export const connectCandidate: Connect = (target) =>
  postgres({
    host: target.host,
    port: target.port,
    database: target.database,
    username: target.user,
    password: target.password,
    max: 1,
    prepare: false,
    connect_timeout: 5,
    idle_timeout: 5,
    onnotice: () => undefined,
    connection: { application_name: 'spec204-shadow-compare', statement_timeout: 30_000 },
  });

const SCHEMA = 'spec204_shadow';

async function withCandidate<T>(
  connect: Connect,
  target: ConnectionTarget,
  work: (sql: postgres.Sql) => Promise<T>,
): Promise<T> {
  const { database } = target;
  const sql = connect(target);
  try {
    const [identity] = await sql<{ db: string; marker: string | null }[]>`
      select current_database() as db, shobj_description(oid, 'pg_database') as marker
      from pg_database where datname = current_database()`.catch(() => {
      throw new ShadowRefusal('candidate-unavailable');
    });
    if (identity?.db !== database || identity.marker !== CANDIDATE_MARKER)
      throw new ShadowRefusal('candidate-marker');
    return await work(sql);
  } finally {
    await sql.end({ timeout: 5 }).catch(() => undefined);
  }
}

const bounded =
  (code: 'candidate-unavailable' | 'candidate-write-failed') =>
  (error: unknown): never => {
    throw error instanceof ShadowRefusal ? error : new ShadowRefusal(code);
  };

/**
 * Operator provisioning on an already-marked candidate database: the candidate tables,
 * least-privilege grants for the run role and a role validity that ends at expiry.
 * TODO(handoff): VALID UNTIL only refuses new logins; open sessions and candidate rows stay until an
 * operator runs `expire`. A scheduled operator step should run it. minion-meta proposals/2026-12-14-spec204-shadow-compare-open-items.md
 */
export async function provisionCandidate(
  destination: ResolvedDestination,
  expiresAt: string,
  connect: Connect = connectCandidate,
): Promise<void> {
  const { database, writerRole } = destination;
  await withCandidate(connect, destination.admin, (sql) =>
    sql
      .begin(async (tx) => {
        await tx.unsafe(`
          create schema if not exists ${SCHEMA};
          create table if not exists ${SCHEMA}.source_cursor (
            source_store text primary key check (source_store ~ '^store-[0-9a-f]{16}$'),
            sequence integer not null check (sequence >= 1),
            revision text not null check (revision ~ '^[0-9a-f]{64}$'),
            written_at timestamptz not null default now()
          );
          create table if not exists ${SCHEMA}.candidate_record (
            family text not null check (family = 'channels'),
            source_store text not null check (source_store ~ '^store-[0-9a-f]{16}$'),
            source_key text not null,
            org_id text,
            value jsonb,
            tombstone boolean not null,
            source_revision text not null check (source_revision ~ '^[0-9a-f]{64}$'),
            source_sequence integer not null,
            primary key (family, source_store, source_key),
            check (tombstone = (value is null))
          );
          -- The stop gate: stop sets 'stopped'; every write bumps 'gate' as its last statement,
          -- so a stop either waits for that commit or makes the write roll back.
          create table if not exists ${SCHEMA}.run_control (
            id boolean primary key default true check (id),
            stopped boolean not null default false,
            gate bigint not null default 0
          );
          insert into ${SCHEMA}.run_control (id) values (true) on conflict do nothing;
          revoke all on database ${database} from public;
          revoke all on schema ${SCHEMA} from public;
          revoke all on all tables in schema ${SCHEMA} from public;
          grant connect on database ${database} to ${writerRole};
          grant usage on schema ${SCHEMA} to ${writerRole};
          grant select, insert, update on ${SCHEMA}.source_cursor, ${SCHEMA}.candidate_record
            to ${writerRole};
          grant select on ${SCHEMA}.run_control to ${writerRole};
          grant update (gate) on ${SCHEMA}.run_control to ${writerRole};
          alter role ${writerRole} valid until '${expiresAt}';
        `);
      })
      .catch(bounded('candidate-unavailable')),
  );
}

/**
 * Replay one approved snapshot of one source store in a single transaction: upsert its
 * records, tombstone the rest of that store, then advance the store cursor. A replayed
 * identical snapshot is a no-op; an older or conflicting one is refused. The last statement
 * locks the stop gate row: a stop recorded before it rolls the write back, and a stop issued
 * after it waits for this commit, so no write commits once a stop has taken effect.
 */
export async function writeSnapshot(
  destination: ResolvedDestination,
  source: SourceExport,
  records: NormalizedRecord[],
  stopped: () => boolean,
  connect: Connect = connectCandidate,
): Promise<WriteSummary> {
  const { sourceStore, sequence, revision } = source;
  return withCandidate(connect, destination.writer, (sql) =>
    sql
      .begin(async (tx) => {
        const [cursor] = await tx<{ sequence: number; revision: string }[]>`
          select sequence, revision from spec204_shadow.source_cursor
          where source_store = ${sourceStore} for update`;
        if (cursor && cursor.sequence > sequence) throw new ShadowRefusal('export-regressed');
        if (cursor && cursor.sequence === sequence) {
          if (cursor.revision !== revision) throw new ShadowRefusal('export-conflict');
          return { sourceStore, sequence, upserted: 0, tombstoned: 0, replay: true };
        }
        for (const item of records) {
          await tx`
            insert into spec204_shadow.candidate_record ${tx({
              family: item.family,
              source_store: sourceStore,
              source_key: item.sourceKey,
              org_id: item.orgId,
              value: tx.json(item.value as unknown as postgres.JSONValue),
              tombstone: false,
              source_revision: revision,
              source_sequence: sequence,
            })}
            on conflict (family, source_store, source_key) do update set
              org_id = excluded.org_id, value = excluded.value, tombstone = false,
              source_revision = excluded.source_revision, source_sequence = excluded.source_sequence`;
        }
        const keys = records.map((item) => item.sourceKey);
        const tombstoned = await tx`
          update spec204_shadow.candidate_record
          set tombstone = true, value = null, source_revision = ${revision}, source_sequence = ${sequence}
          where source_store = ${sourceStore} and not tombstone and not (source_key = any(${keys}::text[]))
          returning 1`;
        // Absence that was already recorded is re-stamped, so the store sits at one revision.
        await tx`
          update spec204_shadow.candidate_record
          set source_revision = ${revision}, source_sequence = ${sequence}
          where source_store = ${sourceStore} and tombstone and not (source_key = any(${keys}::text[]))`;
        await tx`
          insert into spec204_shadow.source_cursor (source_store, sequence, revision)
          values (${sourceStore}, ${sequence}, ${revision})
          on conflict (source_store) do update set
            sequence = excluded.sequence, revision = excluded.revision, written_at = now()`;
        if (stopped()) throw new ShadowRefusal('run-stopped');
        const [gate] = await tx<{ stopped: boolean }[]>`
          update spec204_shadow.run_control set gate = gate + 1 returning stopped`;
        if (!gate || gate.stopped) throw new ShadowRefusal('run-stopped');
        return {
          sourceStore,
          sequence,
          upserted: records.length,
          tombstoned: tombstoned.length,
          replay: false,
        };
      })
      .catch(bounded('candidate-write-failed')),
  );
}

export async function readCandidate(
  destination: ResolvedDestination,
  connect: Connect = connectCandidate,
): Promise<CandidateState> {
  return withCandidate(connect, destination.writer, async (sql) => {
    // A stopped candidate is never compared, even if the local stop record was lost.
    const [gate] = await sql<{ stopped: boolean }[]>`
      select stopped from spec204_shadow.run_control`.catch(bounded('candidate-unavailable'));
    if (!gate || gate.stopped) throw new ShadowRefusal('run-stopped');
    const rows = await sql<
      {
        family: 'channels';
        source_store: string;
        source_key: string;
        org_id: string | null;
        value: ChannelValue | null;
        tombstone: boolean;
        source_revision: string;
        source_sequence: number;
      }[]
    >`select * from spec204_shadow.candidate_record`.catch(bounded('candidate-unavailable'));
    const cursors = await sql<{ source_store: string; sequence: number; revision: string }[]>`
      select source_store, sequence, revision from spec204_shadow.source_cursor`.catch(
      bounded('candidate-unavailable'),
    );
    return {
      rows: rows.map((row) => ({
        family: row.family,
        sourceStore: row.source_store,
        sourceKey: row.source_key,
        orgId: row.org_id,
        value: row.value,
        tombstone: row.tombstone,
        sourceRevision: row.source_revision,
        sourceSequence: row.source_sequence,
      })),
      cursors: cursors.map((row) => ({
        sourceStore: row.source_store,
        sequence: row.sequence,
        revision: row.revision,
      })),
    };
  });
}

/**
 * The candidate's stop gate as the operator connection sees it. A missing gate row reads as
 * stopped; a dropped schema (discard or expiry) reads as absent.
 */
export async function readStopGate(
  destination: ResolvedDestination,
  connect: Connect = connectCandidate,
): Promise<Exclude<StopGate, 'unreadable'>> {
  return withCandidate(connect, destination.admin, async (sql) => {
    const [table] = await sql<{ present: boolean }[]>`
      select to_regclass('spec204_shadow.run_control') is not null as present`.catch(
      bounded('candidate-unavailable'),
    );
    if (!table?.present) return 'absent';
    const [gate] = await sql<{ stopped: boolean }[]>`
      select stopped from spec204_shadow.run_control`.catch(bounded('candidate-unavailable'));
    return gate && !gate.stopped ? 'open' : 'stopped';
  });
}

/**
 * Stop: revoke the run role's writes and logins and end its sessions. With `discard`,
 * also drop every candidate row. Neither touches the retained receipt.
 * TODO(handoff): discard drops the candidate schema, not the operator-created database; dropping it needs
 * a connection to another database, which the guard does not admit. minion-meta proposals/2026-12-14-spec204-shadow-compare-open-items.md
 */
export async function revokeCandidate(
  destination: ResolvedDestination,
  discard: boolean,
  connect: Connect = connectCandidate,
): Promise<void> {
  const { database, writerRole } = destination;
  await withCandidate(connect, destination.admin, async (sql) => {
    // Logins end first. The stop gate is set next: from its commit on, no write can commit
    // (a write already holding the gate finishes first). Then any running statement is
    // cancelled so an in-flight write rolls back now instead of at its gate. Cancel rather
    // than terminate: the session must stay usable to roll back cleanly.
    await sql.unsafe(`alter role ${writerRole} nologin`).catch(bounded('candidate-unavailable'));
    await sql
      .unsafe(
        `do $$ begin
          if to_regclass('${SCHEMA}.run_control') is not null then
            update ${SCHEMA}.run_control set stopped = true;
          end if;
        end $$`,
      )
      .catch(bounded('candidate-unavailable'));
    await sql`
      select pg_cancel_backend(pid) from pg_stat_activity
      where usename = ${writerRole} and datname = ${database} and pid <> pg_backend_pid()`.catch(
      bounded('candidate-unavailable'),
    );
    await sql
      .unsafe(
        `
        do $$ begin
          if exists (select 1 from pg_namespace where nspname = '${SCHEMA}') then
            execute 'revoke insert, update, delete, truncate on all tables in schema ${SCHEMA} from ${writerRole}';
          end if;
        end $$;
        ${discard ? `drop schema if exists ${SCHEMA} cascade; revoke connect on database ${database} from ${writerRole};` : ''}
      `,
      )
      .catch(bounded('candidate-unavailable'));
  });
}

// ── Private receipt store: spec204/shadow/<cohort>/<run-id>/ ─────────────────────

// TODO(handoff): the receipt store is a local private directory; production needs the private operator
// object store and the approved retention policy for receipts and stop/discard records. minion-meta proposals/2026-12-14-spec204-shadow-compare-open-items.md
export function runDirectory(root: string, cohort: string, runId: string): string {
  return join(root, 'spec204', 'shadow', cohort, runId);
}

export function writeReceipt(directory: string, receipt: Receipt): void {
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const temporary = join(directory, `.receipt.${process.pid}.tmp`);
    writeFileSync(temporary, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, join(directory, 'receipt.json'));
  } catch {
    throw new ShadowRefusal('receipt-store');
  }
}

export function readReceipt(directory: string): Receipt | null {
  const file = join(directory, 'receipt.json');
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Receipt) : null;
}

/** Markers are written once and never replaced, so the first stop or discard record stays. */
export function writeMarker(directory: string, marker: RunMarker, at: string): void {
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const file = join(directory, `${marker}.json`);
    if (!existsSync(file))
      writeFileSync(file, `${JSON.stringify({ marker, at })}\n`, { mode: 0o600, flag: 'wx' });
  } catch {
    throw new ShadowRefusal('receipt-store');
  }
}

export function readMarkers(directory: string): RunMarker[] {
  return (['stop', 'discard', 'expired'] as const).filter((marker) =>
    existsSync(join(directory, `${marker}.json`)),
  );
}
