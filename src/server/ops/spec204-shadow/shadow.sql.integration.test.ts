import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { openDisposablePostgres } from '../../../../scripts/qc/disposable-postgres';
import {
  openOperatorNativeChild,
  type OperatorNativeChild,
} from '$server/test-utils/operator-native-child';
import { CANDIDATE_MARKER, type Receipt } from './contract';
import {
  ALIAS_KEY,
  EXPIRES_AT,
  exportText,
  manifestText,
  NOW,
  ORG_A,
  ORG_B,
  registryText,
  seedConfigs,
  STORE_A,
  STORE_B,
} from './fixture';
import { runJob, type Command } from './job';
import { connectCandidate, runDirectory } from './storage';

/**
 * Spec 204 S2-T1 on a disposable loopback PostgreSQL: the canonical Hub database is a
 * restored baseline child; each candidate is a separate marked database with its own run
 * role. Ordinary Hub traffic is the real gateway hydration route over the canonical child.
 * TODO(handoff): S2-T1 also names current screen states; this suite compares canonical rows and the
 * hydration API only. minion-meta proposals/2026-12-14-spec204-shadow-compare-open-items.md
 */
let coreDb: unknown;
const GATEWAY_ID = randomUUID();
vi.mock('$server/db/pg-client', () => ({ getCoreDb: () => coreDb }));
vi.mock('$server/services/gateway.pg.service', () => ({
  resolveGatewayId: async () => GATEWAY_ID,
}));
vi.mock('$server/services/entitlements.service', () => ({
  isEnforced: () => false,
  orgAllowsForConfig: async () => true,
}));
const { GET } = await import('../../../routes/api/internal/channels/resolved/+server');

interface Candidate {
  database: string;
  writerRole: string;
  writerUrl: string;
  adminUrl: string;
  receiptRoot: string;
  directory: string;
  admin: postgres.Sql;
  job(
    command: Command,
    exports: string[],
    options?: { manifest?: string; now?: number },
  ): ReturnType<typeof runJob>;
}

describe('spec204 shadow compare against PostgreSQL', () => {
  let canonical: OperatorNativeChild;
  let controller: Awaited<ReturnType<typeof openDisposablePostgres>>;
  const candidates: Candidate[] = [];
  const fetchSpy = vi.spyOn(globalThis, 'fetch');
  // Every Node socket dial in this file: the job may reach only the loopback test server.
  const socketSpy = vi.spyOn(net.Socket.prototype, 'connect');
  let baselineApi: unknown;
  let baselineSnapshot: Record<string, string>;
  let main: Candidate;
  const { a, b } = seedConfigs();
  const seed = [exportText(STORE_A, 1, a), exportText(STORE_B, 1, b)];
  // Edit: rename alpha and add beta (written last, after three upserts).
  const editConfig = structuredClone(a);
  editConfig.channels.telegram.accounts.alpha = { name: 'Alpha renamed', enabled: true };
  editConfig.channels.telegram.accounts.beta = { name: 'Beta' };
  editConfig.channels.accountOrgs.telegram.beta = [ORG_A];
  const edit = exportText(STORE_A, 2, editConfig);
  // Tombstone: alpha leaves the source.
  const tombConfig = structuredClone(editConfig);
  delete tombConfig.channels.telegram.accounts.alpha;
  delete tombConfig.channels.accountOrgs.telegram.alpha;
  const tomb = exportText(STORE_A, 3, tombConfig);
  const approved = [...seed, edit, tomb];
  // Each run approves exactly the snapshots it replays, so the newest approved snapshot of each
  // store is the one compared; commands without exports read the full approval list.
  const manifestFor = (exports: string[]) => manifestText(exports.length ? exports : approved);

  const apiResult = async () => {
    const response = await GET({ locals: { tenantCtx: {}, serverId: 'srv-shadow' } } as never);
    return { status: response.status, body: await response.json() };
  };

  /** Content digest of every canonical base table: any write anywhere changes it. */
  async function snapshot(): Promise<Record<string, string>> {
    const tables = await canonical.owner<{ name: string }[]>`
      select format('%I.%I', table_schema, table_name) as name from information_schema.tables
      where table_type = 'BASE TABLE' and table_schema not in ('pg_catalog', 'information_schema')
      order by 1`;
    const out: Record<string, string> = {};
    for (const { name } of tables) {
      const [row] = await canonical.owner.unsafe(
        `select count(*)::text || ':' || coalesce(md5(string_agg(t::text, '|' order by t::text)), '') as h from ${name} t`,
      );
      out[name] = row.h as string;
    }
    return out;
  }

  async function newCandidate(): Promise<Candidate> {
    const id = randomBytes(6).toString('hex');
    const database = `spec204_shadow_${id}`;
    const writerRole = `spec204_shadow_w${id}`;
    const password = randomBytes(16).toString('hex');
    await controller.owner.unsafe(`create database ${database}`);
    await controller.owner.unsafe(`comment on database ${database} is '${CANDIDATE_MARKER}'`);
    await controller.owner.unsafe(`create role ${writerRole} login password '${password}'`);
    const base = new URL(process.env.MINION_QC_DATABASE_URL!);
    const writer = new URL(base.href);
    writer.username = writerRole;
    writer.password = password;
    writer.pathname = `/${database}`;
    const admin = new URL(base.href);
    admin.pathname = `/${database}`;
    const receiptRoot = mkdtempSync(join(tmpdir(), 'spec204-shadow-receipts-'));
    const env = {
      SPEC204_SHADOW_WRITER_URL: writer.href,
      SPEC204_SHADOW_ADMIN_URL: admin.href,
      SPEC204_SHADOW_ALIAS_KEY: ALIAS_KEY,
    };
    const registry = registryText(receiptRoot, {
      writerRole,
      host: base.hostname.replace(/^\[(.*)\]$/, '$1'),
      port: Number(base.port),
    });
    const candidate: Candidate = {
      database,
      writerRole,
      writerUrl: writer.href,
      adminUrl: admin.href,
      receiptRoot,
      directory: runDirectory(receiptRoot, 'synthetic', 'run-0001'),
      admin: postgres(admin.href, { max: 1, prepare: false, onnotice: () => undefined }),
      job: (command, exports, options = {}) =>
        runJob({
          command,
          manifestText: options.manifest ?? manifestFor(exports),
          registryText: registry,
          exportTexts: exports,
          env,
          now: () => options.now ?? NOW,
        }),
    };
    candidates.push(candidate);
    return candidate;
  }

  const rows = (candidate: Candidate) =>
    candidate.admin<
      {
        source_store: string;
        source_key: string;
        source_sequence: number;
        tombstone: boolean;
        value: unknown;
      }[]
    >`
      select source_store, source_key, source_sequence, tombstone, value
      from spec204_shadow.candidate_record order by source_store, source_key`;
  const receiptOf = (candidate: Candidate) =>
    JSON.parse(readFileSync(join(candidate.directory, 'receipt.json'), 'utf8')) as Receipt;
  const writerCanLogin = (candidate: Candidate, database = candidate.database) => {
    const url = new URL(candidate.writerUrl);
    url.pathname = `/${database}`;
    const sql = postgres(url.href, { max: 1, connect_timeout: 3, onnotice: () => undefined });
    return sql`select 1`.then(
      () => sql.end().then(() => true),
      () => sql.end().then(() => false),
    );
  };

  beforeAll(async () => {
    canonical = await openOperatorNativeChild('shadow');
    controller = await openDisposablePostgres();
    coreDb = drizzle(canonical.owner);
    // Canonical Hub state: the same channel keys the exports carry, for a test org.
    await canonical.owner`insert into gateway (id, name, url) values (${GATEWAY_ID}, 'Shadow fixture gateway', 'wss://gateway.invalid')`;
    await canonical.owner`insert into channels (id, tenant_id, gateway_id, type, label, account_id, allow_from, auth_ref, settings)
      values ('live-tg-1', ${ORG_A}, ${GATEWAY_ID}, 'telegram', 'Live one', '1', '{"101"}', null, '{}'),
             ('live-wa-sales', ${ORG_B}, ${GATEWAY_ID}, 'whatsapp', 'Live sales', 'sales', '{"*"}', 'whatsapp/sales', '{"debounceMs": 500}')`;
    await canonical.owner`insert into channel_bindings (tenant_id, channel_id, match_kind, agent_id)
      values (${ORG_A}, 'live-tg-1', 'catchall', 'helper')`;
    // Production keeps candidates on another cluster; here they share one, so the canonical
    // database is closed to every role that was not explicitly granted.
    await canonical.owner.unsafe(
      `revoke connect on database ${canonical.identity.name} from public`,
    );
    baselineApi = await apiResult();
    baselineSnapshot = await snapshot();
    main = await newCandidate();
    expect((await main.job('provision', [])).code).toBe('provisioned');
  });

  afterAll(async () => {
    // Every step is independent: one failed drop must not skip the rest or the closes.
    const quietly = (step: () => unknown) =>
      Promise.resolve()
        .then(step)
        .catch(() => undefined);
    try {
      for (const candidate of candidates) {
        await quietly(() => candidate.admin.end({ timeout: 5 }));
        await quietly(() =>
          controller.owner.unsafe(`drop database if exists ${candidate.database} with (force)`),
        );
        await quietly(() => controller.owner.unsafe(`drop role if exists ${candidate.writerRole}`));
        rmSync(candidate.receiptRoot, { recursive: true, force: true });
      }
    } finally {
      await quietly(() => controller?.close());
      await quietly(() => canonical?.close());
      fetchSpy.mockRestore();
      socketSpy.mockRestore();
    }
  });

  it('seeds approved exports from two stores whose legacy keys are both 1 and reports complete', async () => {
    const result = await main.job('run', seed);
    expect([result.code, result.exitCode]).toEqual(['complete', 0]);
    expect(result.receipt!.writes.map((item) => [item.sourceStore, item.upserted])).toEqual([
      [STORE_A, 3],
      [STORE_B, 1],
    ]);
    const stored = await rows(main);
    expect(
      stored.filter((row) => row.source_key === 'telegram/1').map((row) => row.source_store),
    ).toEqual([STORE_A, STORE_B]);
    const receipt = receiptOf(main);
    expect(receipt.families[0]).toMatchObject({
      expected: 4,
      compared: 4,
      complete: 4,
      excluded: 1,
      eligible: true,
    });
    expect(new Set(receipt.records.map((item) => item.record)).size).toBe(4);
    expect(receipt.records.every((item) => item.sourceRevision === item.candidateRevision)).toBe(
      true,
    );
  });

  it('keeps candidate rows apart from canonical rows that share the same channel keys', async () => {
    // The canonical telegram/1 and whatsapp/sales rows are untouched and still served.
    expect(await snapshot()).toEqual(baselineSnapshot);
    expect(await apiResult()).toEqual(baselineApi);
    const [live] =
      await canonical.owner`select label, allow_from from channels where id = 'live-tg-1'`;
    expect({ ...live }).toEqual({ label: 'Live one', allow_from: ['101'] });
    const [copied] =
      await main.admin`select value->'channel'->>'label' as label from spec204_shadow.candidate_record
      where source_store = ${STORE_A} and source_key = 'telegram/1'`;
    expect(copied.label).toBe('Store A one');
  });

  it('replays an identical approved export as a no-op retry', async () => {
    const before = await rows(main);
    const result = await main.job('run', seed);
    expect(result.code).toBe('complete');
    expect(result.receipt!.writes.every((item) => item.replay && item.upserted === 0)).toBe(true);
    expect(await rows(main)).toEqual(before);
  });

  it('rolls back a partial write and reports missing and stale until the retry completes', async () => {
    await main.admin.unsafe(`
      create function spec204_shadow.fixture_fault() returns trigger language plpgsql as $$
      begin raise exception 'fixture fault'; end $$;
      create trigger fixture_fault before insert on spec204_shadow.candidate_record for each row
        when (new.source_key = 'telegram/beta') execute function spec204_shadow.fixture_fault();`);
    const before = await rows(main);
    const failed = await main.job('run', [edit, seed[1]]);
    expect([failed.code, failed.exitCode]).toEqual(['candidate-write-failed', 2]);
    expect(await rows(main)).toEqual(before);
    const [cursor] =
      await main.admin`select sequence from spec204_shadow.source_cursor where source_store = ${STORE_A}`;
    expect(cursor.sequence).toBe(1);
    expect(failed.receipt!.families[0]).toMatchObject({
      expected: 5,
      missing: 1,
      stale: 3,
      complete: 1,
      eligible: false,
    });
    expect(failed.receipt!.error).toBe('candidate-write-failed');

    await main.admin.unsafe(`drop trigger fixture_fault on spec204_shadow.candidate_record;
      drop function spec204_shadow.fixture_fault()`);
    const retried = await main.job('run', [edit, seed[1]]);
    expect([retried.code, retried.exitCode]).toEqual(['complete', 0]);
    expect(retried.receipt!.families[0]).toMatchObject({ expected: 5, complete: 5 });
  });

  it('replays an edit and a tombstone at the approved revisions', async () => {
    const [alphaEdited] =
      await main.admin`select value->'channel'->>'label' as label from spec204_shadow.candidate_record
      where source_store = ${STORE_A} and source_key = 'telegram/alpha'`;
    expect(alphaEdited.label).toBe('Alpha renamed');
    const result = await main.job('run', [tomb, seed[1]]);
    expect([result.code, result.exitCode]).toEqual(['complete', 0]);
    expect(result.receipt!.writes[0]).toMatchObject({ sequence: 3, upserted: 3, tombstoned: 1 });
    const alpha = (await rows(main)).find(
      (row) => row.source_store === STORE_A && row.source_key === 'telegram/alpha',
    )!;
    expect(alpha).toMatchObject({ tombstone: true, value: null, source_sequence: 3 });
    const tombstones = result.receipt!.records.filter((item) => item.tombstone);
    expect(tombstones.map((item) => item.disposition)).toEqual(['complete']);
    expect(result.receipt!.families[0]).toMatchObject({ expected: 4, compared: 4, eligible: true });
  });

  it('refuses an older or conflicting snapshot after a newer one', async () => {
    const before = await rows(main);
    const older = await main.job('run', [edit, seed[1]]);
    expect([older.code, older.exitCode]).toEqual(['export-regressed', 2]);
    const conflicting = exportText(STORE_A, 3, a);
    const conflict = await main.job('run', [conflicting, seed[1]], {
      manifest: manifestText([conflicting, seed[1]]),
    });
    expect(conflict.code).toBe('export-conflict');
    expect(await rows(main)).toEqual(before);
    // Re-establish the current receipt for the next cases.
    expect((await main.job('compare', [tomb, seed[1]])).code).toBe('complete');
  });

  it('reports divergent when candidate state differs at the same revision', async () => {
    await main.admin`update spec204_shadow.candidate_record
      set value = jsonb_set(value, '{channel,allowFrom}', '["999"]') where source_store = ${STORE_B}`;
    const result = await main.job('compare', [tomb, seed[1]]);
    expect([result.code, result.exitCode]).toEqual(['findings', 1]);
    expect(result.receipt!.families[0]).toMatchObject({ divergent: 1, eligible: false });
    await main.admin`update spec204_shadow.candidate_record
      set value = jsonb_set(value, '{channel,allowFrom}', '[]') where source_store = ${STORE_B}`;
    expect((await main.job('compare', [tomb, seed[1]])).code).toBe('complete');
  });

  it('reports stale when the approved evidence window has passed', async () => {
    const result = await main.job('compare', [tomb, seed[1]], { now: NOW + 2 * 86_400_000 });
    expect(result.code).toBe('findings');
    expect(result.receipt!.families[0]).toMatchObject({ stale: 5, complete: 0, eligible: false });
    expect(result.receipt!.sources.map((item) => item.evidence)).toEqual(['expired', 'expired']);
  });

  it('refuses a canonical destination selector and registry entries that point at canonical storage', async () => {
    const connect = vi.fn(connectCandidate);
    const canonicalUrl = new URL(process.env.MINION_QC_DATABASE_URL!);
    canonicalUrl.pathname = `/${canonical.identity.name}`;
    const env = {
      SPEC204_SHADOW_WRITER_URL: canonicalUrl.href,
      SPEC204_SHADOW_ADMIN_URL: canonicalUrl.href,
      SPEC204_SHADOW_ALIAS_KEY: ALIAS_KEY,
    };
    const bind = {
      host: canonicalUrl.hostname.replace(/^\[(.*)\]$/, '$1'),
      port: Number(canonicalUrl.port),
    };
    const attempt = (
      manifest: string,
      entry: Record<string, unknown> = {},
      extraEnv: Record<string, string> = { SUPABASE_DB_URL: canonicalUrl.href },
    ) =>
      runJob({
        command: 'run',
        manifestText: manifest,
        registryText: registryText(main.receiptRoot, { ...bind, ...entry }),
        exportTexts: seed,
        env: { ...env, ...extraEnv },
        now: () => NOW,
        connect,
      });
    expect((await attempt(manifestText(approved, { destination: 'hub-canonical' }))).code).toBe(
      'canonical-destination',
    );
    expect((await attempt(manifestText(approved), { canonical: true })).code).toBe(
      'canonical-destination',
    );
    expect((await attempt(manifestText(approved), { writerUrlEnv: 'SUPABASE_DB_URL' })).code).toBe(
      'canonical-destination',
    );
    // A candidate on the same host:port as a canonical connection is not a separate cluster.
    expect((await attempt(manifestText(approved))).code).toBe('canonical-destination');
    // Without that variable set, the canonical database name is still refused by the guard.
    expect((await attempt(manifestText(approved), {}, {})).code).toBe('destination-invalid');
    expect(connect).not.toHaveBeenCalled();
    expect(await snapshot()).toEqual(baselineSnapshot);
  });

  it('grants the run role no canonical access and canonical roles no candidate access', async () => {
    expect(await writerCanLogin(main, canonical.identity.name)).toBe(false);
    const [canonicalGrants] = await canonical.owner`
      select count(*)::int as n from information_schema.role_table_grants where grantee = ${main.writerRole}`;
    expect(canonicalGrants.n).toBe(0);
    const [privileges] = await main.admin`
      select has_database_privilege(${main.writerRole}, ${canonical.identity.name}, 'CONNECT') as canonical_connect,
             has_table_privilege(${main.writerRole}, 'spec204_shadow.candidate_record', 'DELETE') as can_delete,
             has_table_privilege(${main.writerRole}, 'spec204_shadow.candidate_record', 'TRUNCATE') as can_truncate,
             has_schema_privilege(${main.writerRole}, 'spec204_shadow', 'CREATE') as can_create,
             has_column_privilege(${main.writerRole}, 'spec204_shadow.run_control', 'stopped', 'UPDATE') as can_clear_stop,
             (select rolvaliduntil from pg_roles where rolname = ${main.writerRole}) as valid_until`;
    expect({ ...privileges, valid_until: (privileges.valid_until as Date).toISOString() }).toEqual({
      canonical_connect: false,
      can_delete: false,
      can_truncate: false,
      can_create: false,
      can_clear_stop: false,
      valid_until: EXPIRES_AT,
    });
    for (const role of [
      'app_ledger',
      'authenticated',
      'anon',
      'service_role',
      'app_assistant_ro',
    ]) {
      const [access] = await main.admin`
        select has_database_privilege(${role}, ${main.database}, 'CONNECT') as connect,
               has_table_privilege(${role}, 'spec204_shadow.candidate_record', 'SELECT') as read`;
      expect([role, access.connect, access.read]).toEqual([role, false, false]);
    }
  });

  it('leaves canonical rows and resolved API results unchanged when the candidate fails during Hub traffic', async () => {
    const failing = await newCandidate();
    expect((await failing.job('provision', [])).code).toBe('provisioned');
    // Failure 1: the candidate database stops accepting connections.
    await controller.owner.unsafe(`alter database ${failing.database} allow_connections false`);
    const [down, ...traffic] = await Promise.all([
      failing.job('run', seed),
      ...Array.from({ length: 20 }, apiResult),
    ]);
    expect([down.code, down.exitCode]).toEqual(['candidate-unavailable', 2]);
    expect(down.receipt!.families[0]).toMatchObject({ expected: 4, missing: 4, eligible: false });
    expect(traffic.every((item) => JSON.stringify(item) === JSON.stringify(baselineApi))).toBe(
      true,
    );

    // Failure 2: the candidate transaction breaks after it has started writing.
    await controller.owner.unsafe(`alter database ${failing.database} allow_connections true`);
    await failing.admin.unsafe(`
      create function spec204_shadow.fixture_fault() returns trigger language plpgsql as $$
      begin perform pg_sleep(0.3); raise exception 'fixture fault'; end $$;
      create trigger fixture_fault before insert on spec204_shadow.candidate_record for each row
        when (new.source_key = 'telegram/alpha') execute function spec204_shadow.fixture_fault();`);
    const [broken, ...moreTraffic] = await Promise.all([
      failing.job('run', seed),
      ...Array.from({ length: 20 }, apiResult),
    ]);
    expect(broken.code).toBe('candidate-write-failed');
    expect(moreTraffic.every((item) => JSON.stringify(item) === JSON.stringify(baselineApi))).toBe(
      true,
    );
    expect(await snapshot()).toEqual(baselineSnapshot);
  });

  it('stops a run: an in-flight write rolls back or commits before stop returns, the role loses writes and advancement ends', async () => {
    const run = await newCandidate();
    await run.job('provision', []);
    expect((await run.job('run', seed)).code).toBe('complete');
    const before = await rows(run);
    // The stop gate, not the marker file, decides the commit: a stop recorded in the candidate
    // after the job's own marker check still rolls the write back.
    await run.admin`update spec204_shadow.run_control set stopped = true`;
    expect((await run.job('run', [edit, seed[1]])).code).toBe('run-stopped');
    expect(await rows(run)).toEqual(before);
    expect(existsSync(join(run.directory, 'stop.json'))).toBe(false);
    await run.admin`update spec204_shadow.run_control set stopped = false`;

    await run.admin.unsafe(`
      create function spec204_shadow.fixture_slow() returns trigger language plpgsql as $$
      begin perform pg_sleep(10); return new; end $$;
      create trigger fixture_slow before insert on spec204_shadow.candidate_record for each row
        when (new.source_key = 'telegram/beta') execute function spec204_shadow.fixture_slow();`);
    const inFlight = run.job('run', [edit, seed[1]]);
    let sleeping = 0;
    for (let i = 0; i < 100 && sleeping === 0; i++) {
      const [busy] = await run.admin`select count(*)::int as n from pg_stat_activity
        where usename = ${run.writerRole} and wait_event = 'PgSleep'`;
      sleeping = busy.n;
      if (sleeping === 0) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    // Without a write in flight this case would prove nothing.
    expect(sleeping).toBeGreaterThan(0);
    expect((await run.job('stop', [])).code).toBe('stopped');
    expect((await inFlight).code).toBe('run-stopped');
    expect(await rows(run)).toEqual(before);
    expect(existsSync(join(run.directory, 'stop.json'))).toBe(true);
    expect(receiptOf(run).status).toBe('complete'); // the retained receipt, now ineligible
    const status = await run.job('status', []);
    expect([status.code, status.reasons]).toEqual([
      'not-eligible',
      ['marker-stop', 'gate-stopped'],
    ]);
    expect((await run.job('run', seed)).code).toBe('run-stopped');
    expect(await writerCanLogin(run)).toBe(false);
    const [grant] =
      await run.admin`select has_table_privilege(${run.writerRole}, 'spec204_shadow.candidate_record', 'INSERT') as insert`;
    expect(grant.insert).toBe(false);

    // The database gate, not the local marker files, decides compare and status: with the
    // marker lost and the run role able to log in again, the stopped run still cannot count.
    rmSync(join(run.directory, 'stop.json'));
    await run.admin.unsafe(`alter role ${run.writerRole} login`);
    const lostStatus = await run.job('status', []);
    expect([lostStatus.code, lostStatus.reasons]).toEqual(['not-eligible', ['gate-stopped']]);
    expect((await run.job('compare', seed)).code).toBe('run-stopped');
    expect((await run.job('status', [])).reasons).toEqual(['gate-stopped']);
  });

  it('discards candidate data and keeps the redacted receipt', async () => {
    const run = await newCandidate();
    await run.job('provision', []);
    expect((await run.job('run', seed)).code).toBe('complete');
    expect((await run.job('discard', [])).code).toBe('discarded');
    const [schema] = await run.admin`select to_regnamespace('spec204_shadow') as oid`;
    expect(schema.oid).toBeNull();
    expect(existsSync(join(run.directory, 'discard.json'))).toBe(true);
    expect(receiptOf(run).status).toBe('complete');
    expect((await run.job('status', [])).reasons).toEqual(['marker-discard', 'gate-absent']);
    expect((await run.job('compare', seed)).code).toBe('run-discarded');
    expect(await writerCanLogin(run)).toBe(false);
  });

  it('expires a run: refuses access, deletes candidate data and ends eligibility', async () => {
    const run = await newCandidate();
    await run.job('provision', []);
    expect((await run.job('run', seed)).code).toBe('complete');
    expect((await run.job('expire', [])).code).toBe('not-expired');
    const later = Date.parse(EXPIRES_AT);
    expect((await run.job('compare', seed, { now: later })).code).toBe('run-expired');
    expect((await run.job('expire', [], { now: later })).code).toBe('expired');
    const [schema] = await run.admin`select to_regnamespace('spec204_shadow') as oid`;
    expect(schema.oid).toBeNull();
    expect(existsSync(join(run.directory, 'expired.json'))).toBe(true);
    expect((await run.job('status', [])).reasons).toEqual(['marker-expired', 'gate-absent']);
    expect((await run.job('run', seed)).code).toBe('run-expired');
    expect(await writerCanLogin(run)).toBe(false);
  });

  it('makes zero canonical config, claim, notification, job or dispatch writes, no fetch calls and dials only the loopback test server', async () => {
    const after = await snapshot();
    expect(after).toEqual(baselineSnapshot);
    for (const table of [
      'public.channels',
      'public.channel_bindings',
      'public.config_snapshots',
      'public.gateway_lease',
      'public.channel_pairing_requests',
      'public.bg_jobs',
      'public.job_effects',
      'public.notif_log',
    ])
      expect(Object.keys(after)).toContain(table);
    expect(await apiResult()).toEqual(baselineApi);
    expect(fetchSpy).not.toHaveBeenCalled();
    const server = new URL(process.env.MINION_QC_DATABASE_URL!);
    const dialled = new Set(
      socketSpy.mock.calls.map((args) => {
        const [first, second] = args as unknown[];
        const target =
          first && typeof first === 'object'
            ? (first as { host?: string; port?: number; path?: string })
            : { port: first as number, host: second as string };
        return target.path ?? `${target.host}:${target.port}`;
      }),
    );
    expect(dialled.size).toBeGreaterThan(0);
    expect([...dialled]).toEqual([`${server.hostname.replace(/^\[(.*)\]$/, '$1')}:${server.port}`]);
  });
});
