import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/postgres-js';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { openDisposablePostgres } from '../../../scripts/qc/disposable-postgres';
import { applyHubMigration } from '../../../scripts/db-migrate-core';
import {
  L1_FIXTURE as f,
  seedGatewaySessionAuthority,
} from '../../../scripts/qa/seed/gateway-session-authority';
import {
  certifySession,
  certifySessionGrant,
  revokeSessionAuthority,
  readCertifiedSessionByKey,
  readCertifiedSessionById,
  type AuthorityDependencies,
  type PolicySelector,
  type LockedPolicy,
} from './gateway-session-authority.service';

const schema = `qc_job_stock_${randomUUID().replaceAll('-', '')}`;
const migration = readFileSync(
  'supabase/migrations/20261222090000_gateway_session_authority.sql',
  'utf8',
);
const rollback = readFileSync(
  'supabase/scripts/2026-12-22-gateway-session-authority-rollback.sql',
  'utf8',
);
let harness: Awaited<ReturnType<typeof openDisposablePostgres>>;
let writer: ReturnType<typeof harness.createConnection>;
let reader: typeof writer;
let replicas: [typeof writer, typeof writer];
let replicaTurn = 0;
async function restartReplicas() {
  if (replicas) await Promise.all(replicas.map((client) => client.end({ timeout: 5 })));
  replicas = [harness.createConnection(), harness.createConnection()];
  replicaTurn = 0;
}
let deps: AuthorityDependencies;
const host = Object.freeze({ replica: 'R1' }),
  host2 = Object.freeze({ replica: 'R2' });
const delegateHost = Object.freeze({ replica: 'delegate' });
const identities = new WeakMap<
  object,
  { actorId: string; gatewayId: string; environment: 'dev' | 'prd' }
>([
  [host, { actorId: f.actor, gatewayId: f.gateway, environment: 'dev' }],
  [host2, { actorId: f.actor, gatewayId: f.gateway, environment: 'dev' }],
  [delegateHost, { actorId: f.delegate, gatewayId: f.gateway, environment: 'dev' }],
]);
const loadSql = (file: string) => readFileSync(file, 'utf8');
const fixtureKeys = [
  'a-session',
  'replay',
  'delegate',
  'copy',
  'inactive',
  'bad-policy',
  'absent-policy',
  'prd-on-dev',
  'foreign',
  'missing-provenance',
  'bad-path',
  'occupied-id',
  'no-placement',
  'bounded',
  'grant',
  'race-channel',
  'race-placement',
  'race-policy',
  'race-policy-removal',
  'expires-before-commit',
  'abort',
  'cas',
  'revision',
];
const restoreScope =
  'canonical_keys=ARRAY[' + fixtureKeys.map((k) => "'" + k + "'").join(',') + ']';
// No network, filesystem transcript or provider adapter is provided to the service.
const network = vi.fn(() => {
  throw new Error('External transport forbidden');
});
let afterLookup: (() => Promise<void>) | undefined;
let beforeFinal: (() => Promise<void>) | undefined;

async function policyEditor(actor: string, change: string) {
  await writer.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtextextended(${schema + ':' + f.orgA + ':' + actor},220))`;
    if (change === 'RESTORE') {
      await tx.unsafe(
        `insert into ${schema}.fixture_policy values ($1,1000,$2,$3,$4,'dev',$5::text[],'owner',null,false,clock_timestamp()-interval '1 hour',clock_timestamp()+interval '1 hour') on conflict(actor_id) do nothing`,
        ['policy-restored-' + randomUUID(), actor, f.orgA, f.gateway, fixtureKeys],
      );
      await tx.unsafe(
        `update ${schema}.fixture_policy set revoked=false,not_before=clock_timestamp()-interval '1 hour',expires_at=clock_timestamp()+interval '1 hour',gateway_id=$2,environment='dev',${restoreScope},actions=ARRAY['certifySession','certifySessionGrant','revokeSessionAuthority','readCertifiedSessionByKey','readCertifiedSessionById']::text[],revision=revision+1 where actor_id=$1`,
        [actor, f.gateway],
      );
    } else if (change === 'DELETE')
      await tx.unsafe(`delete from ${schema}.fixture_policy where actor_id=$1`, [actor]);
    else
      await tx.unsafe(
        `update ${schema}.fixture_policy set ${change}, revision=revision+1 where actor_id=$1`,
        [actor],
      );
  });
}
async function restorePolicy() {
  await policyEditor(f.actor, 'RESTORE');
}
function certificate(key = 'a-session', overrides = {}) {
  return {
    gatewayId: f.gateway,
    environment: 'dev' as const,
    ownerOrgId: f.orgA,
    canonicalKey: key,
    sessionId: `id-${key}`,
    requestId: randomUUID(),
    expectedGeneration: '0',
    storageDomainId: 'fixture-domain',
    storageIncarnation: 'fixture-boot',
    transcriptLocator: `/fixture/${key}.jsonl`,
    personalOwnerProfileId: null,
    state: 'certified' as const,
    certificationReceipt: `evidence-${key}`,
    provenance: [`fixture:${key}`],
    ...overrides,
  };
}
function selector(key: string) {
  return {
    gatewayId: f.gateway,
    environment: 'dev' as const,
    ownerOrgId: f.orgA,
    canonicalKey: key,
  };
}
async function counts() {
  const [row] = await reader.unsafe(`select
    (select count(*)::int from ${schema}.gateway_session_authority) as certificates,
    (select count(*)::int from ${schema}.gateway_session_authority_grants) as grants,
    (select count(*)::int from ${schema}.gateway_session_authority_receipts) as receipts,
    (select coalesce(sum(generation),0)::text from ${schema}.gateway_session_authority) as generations,
    (select coalesce(jsonb_agg(to_jsonb(c) order by logical_gateway_id,environment,canonical_key)::text,'[]') from ${schema}.gateway_session_authority c) as certificate_state,
    (select coalesce(jsonb_agg(to_jsonb(g) order by logical_gateway_id,environment,canonical_key,grant_id)::text,'[]') from ${schema}.gateway_session_authority_grants g) as grant_state,
    (select coalesce(jsonb_agg(to_jsonb(r) order by logical_gateway_id,environment,request_id)::text,'[]') from ${schema}.gateway_session_authority_receipts r) as receipt_state`);
  // Whole-row text also detects payload-only changes and preserves bigint precision.
  return row;
}
async function refuse(input: ReturnType<typeof certificate>, code: string, context = host) {
  const before = await counts();
  expect(await certifySession(context, input, deps)).toEqual({ status: 'refused', code });
  expect(await counts()).toEqual(before);
}
beforeAll(async () => {
  harness = await openDisposablePostgres();
  console.info('L1 guarded fixture receipt', {
    ...harness.identity,
    schema,
    tenants: 2,
    providerCalls: 0,
    transcriptOpens: 0,
    eventCalls: 0,
    jobCalls: 0,
  });
  writer = harness.createConnection();
  reader = harness.createConnection();
  await restartReplicas();
  // This task exclusively owns the disposable database. Canonical tables mirror the
  // bridge's current columns; no captured application rows or shared catalog refresh.
  await writer.unsafe(`create schema ${schema};
    create table public.organizations(id uuid primary key,name text,status text,role_model text,default_role_key text);
    create table public.profiles(id uuid primary key,deletion_pending boolean);
    create table public.organization_members(organization_id uuid,profile_id uuid,role text,primary key(organization_id,profile_id));
    create table public.member_roles(org_id uuid,profile_id uuid,role_key text);
    create table public.org_roles(org_id text,key text);
    create table public.permission_rules(org_id uuid,role_key text,module text,can_view boolean,can_create boolean,can_edit boolean,can_delete boolean,can_export boolean,can_manage boolean,if_owner boolean,field_level int);
    create table public.gateway(id uuid primary key,channel text);
    create table public.org_binding_placement(org_id uuid,gateway_id uuid,primary key(org_id,gateway_id));
    do $$ declare r text; begin foreach r in array array['app_ledger','anon','authenticated','service_role','app_assistant_ro'] loop
      if not exists(select 1 from pg_roles where rolname=r) then execute format('create role %I nologin',r); end if; end loop; end $$;
    create table ${schema}.fixture_policy(policy_id text,revision bigint,actor_id uuid primary key,owner_org_id uuid,
      gateway_id uuid,environment text,canonical_keys text[],kind text,delegation_ref text,revoked boolean,
      not_before timestamptz,expires_at timestamptz,
      actions text[] not null default ARRAY['certifySession','certifySessionGrant','revokeSessionAuthority','readCertifiedSessionByKey','readCertifiedSessionById']::text[]);`);
  await writer.unsafe(loadSql('supabase/migrations/20261116190000_operator_authority_bridge.sql'));
  await writer.unsafe(`create table ${schema}.hub_migrations(version text primary key)`);
  expect(
    await applyHubMigration(writer, {
      version: '20261222090000',
      body: migration.replaceAll('public.gateway_session_', `${schema}.gateway_session_`),
      ledgerSchema: schema,
    }),
  ).toBe(true);
  expect(await seedGatewaySessionAuthority(writer)).toHaveLength(2);
  for (const [actor, kind, ref] of [
    [f.actor, 'owner', null],
    [f.delegate, 'delegate', 'fixture-delegation'],
  ])
    await writer.unsafe(
      `insert into ${schema}.fixture_policy values ($1,1,$2,$3,$4,'dev',$7::text[],$5,$6,false,clock_timestamp()-interval '1 hour',clock_timestamp()+interval '1 hour')`,
      [`policy-${kind}`, actor, f.orgA, f.gateway, kind, ref, fixtureKeys],
    );
  deps = {
    schema,
    transaction: (fn) =>
      drizzle(replicas[replicaTurn++ % 2]).transaction((tx) =>
        fn(tx as unknown as import('$server/db/with-org-core').CoreTx),
      ),
    readVerifiedHost: (context) => identities.get(context) ?? null,
    async readLockedPolicy(tx, selector: PolicySelector) {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${schema + ':' + selector.ownerOrgId + ':' + selector.actorId},220))`,
      );
      const query = sql`select policy_id as "policyId", revision::text as revision,
        actor_id::text as "actorId",owner_org_id::text as "ownerOrgId",gateway_id::text as "gatewayId",
        environment, case when ${selector.canonicalKey}=any(canonical_keys) then ${selector.canonicalKey} else '' end as "canonicalKey",kind,delegation_ref as "delegationRef",revoked,
        actions,
        not_before::text as "notBefore",expires_at::text as "expiresAt" from `;
      const from = sql.raw(`${schema}.fixture_policy`);
      const read = async () => {
        const [row] = await tx.execute<LockedPolicy>(
          sql`${query}${from} where actor_id=${selector.actorId}::uuid for share`,
        );
        return row ?? null;
      };
      const snapshot = await read();
      await afterLookup?.();
      return snapshot
        ? {
            snapshot,
            async validateBeforeCommit() {
              await beforeFinal?.();
              return read();
            },
          }
        : null;
    },
  };
  vi.stubGlobal('fetch', network);
});
afterAll(async () => {
  vi.unstubAllGlobals();
  expect(network).not.toHaveBeenCalled();
  if (harness) {
    await writer?.unsafe(`drop schema if exists ${schema} cascade;
      drop function if exists public.minion_operator_authority_v1(uuid,uuid,boolean);
      drop table if exists public.org_binding_placement,public.gateway,public.permission_rules,public.org_roles,public.member_roles,public.organization_members,public.profiles,public.organizations cascade`);
    await harness.close();
  }
});

describe('gateway session authority', () => {
  it('L01 exact certified binding', async () => {
    const input = certificate();
    const result = await certifySession(host, input, deps);
    expect(result).toMatchObject({
      status: 'committed',
      receipt: { version: 1, generation: '1', ownerOrgId: f.orgA },
    });
    const [durable] = await reader.unsafe(
      `select owner_org_id::text,session_id,storage_domain_id,storage_incarnation,transcript_locator,generation::text from ${schema}.gateway_session_authority where logical_gateway_id=$1 and environment='dev' and canonical_key=$2`,
      [f.gateway, input.canonicalKey],
    );
    expect(durable).toEqual({
      owner_org_id: f.orgA,
      session_id: input.sessionId,
      storage_domain_id: input.storageDomainId,
      storage_incarnation: input.storageIncarnation,
      transcript_locator: input.transcriptLocator,
      generation: '1',
    });
    const key = await readCertifiedSessionByKey(host, selector(input.canonicalKey), deps);
    const id = await readCertifiedSessionById(
      host,
      { gatewayId: f.gateway, environment: 'dev', ownerOrgId: f.orgA, sessionId: input.sessionId },
      deps,
    );
    expect(key).toEqual(id);
    expect(
      await readCertifiedSessionById(
        host,
        {
          gatewayId: f.gateway,
          environment: 'dev',
          ownerOrgId: f.orgA,
          sessionId: input.canonicalKey,
        },
        deps,
      ),
    ).toEqual({ status: 'unavailable' });
    expect(key).toMatchObject({
      status: 'certified',
      record: {
        canonicalKey: input.canonicalKey,
        sessionId: input.sessionId,
        transcriptLocator: input.transcriptLocator,
        generation: '1',
        lastRequestId: input.requestId,
      },
    });
    const [other] = await reader.unsafe(
      `select count(*)::int as n from ${schema}.gateway_session_authority where owner_org_id=$1`,
      [f.orgB],
    );
    expect(other.n).toBe(0);
  });
  it('L02 restart and lost reply', async () => {
    const input = certificate('replay');
    const original = await certifySession(host, input, deps),
      before = await counts();
    expect(original).toMatchObject({
      status: 'committed',
      receipt: { version: 1, generation: '1' },
    });
    await restartReplicas();
    const replayed = await certifySession(host2, input, { ...deps });
    expect(replayed).toEqual(original);
    expect(JSON.stringify(replayed)).toBe(JSON.stringify(original));
    expect(await counts()).toEqual(before);
    await refuse({ ...input, transcriptLocator: '/fixture/changed.jsonl' }, 'request-conflict');
    await policyEditor(f.actor, 'revoked=true');
    await refuse(input, 'uncertified-delegate');
    await restorePolicy();
    expect(await certifySession(host2, input, deps)).toEqual(original);
    for (const change of [
      "expires_at=clock_timestamp()-interval '1 second'",
      "canonical_keys=ARRAY['another-resource']",
      "actions=ARRAY['readCertifiedSessionByKey']::text[]",
      "gateway_id='" + f.otherGateway + "'",
      'DELETE',
    ]) {
      await policyEditor(f.actor, change);
      await refuse(input, 'uncertified-delegate');
      await restorePolicy();
      expect(await certifySession(host2, input, deps)).toEqual(original);
    }
    const [stored] = await reader.unsafe(
      `select result from ${schema}.gateway_session_authority_receipts where request_id=$1`,
      [input.requestId],
    );
    expect(stored.result).toEqual(original.status === 'committed' ? original.receipt : null);
  });
  it('L03 owner and delegate admission', async () => {
    expect(await certifySession(delegateHost, certificate('delegate'), deps)).toMatchObject({
      status: 'committed',
      receipt: { delegationRef: 'fixture-delegation' },
    });
    await refuse(certificate('copy'), 'inactive-certifier', { ...host });
    await writer`update public.profiles set deletion_pending=true where id=${f.actor}`;
    await refuse(certificate('inactive'), 'inactive-certifier');
    await writer`update public.profiles set deletion_pending=false where id=${f.actor}`;
    for (const change of [
      'revoked=true',
      "expires_at=clock_timestamp()-interval '1 second'",
      "not_before=clock_timestamp()+interval '1 hour'",
      "gateway_id='" + f.otherGateway + "'",
      "canonical_keys=ARRAY['another-resource']",
      "actions=ARRAY['readCertifiedSessionByKey']::text[]",
    ]) {
      await policyEditor(f.actor, change);
      await refuse(certificate('bad-policy'), 'uncertified-delegate');
      await restorePolicy();
    }
    await policyEditor(f.actor, 'DELETE');
    await refuse(certificate('absent-policy'), 'uncertified-delegate');
    await restorePolicy();
  });
  it('L04 identity provenance and canonical target refusal', async () => {
    await refuse(certificate('prd-on-dev', { environment: 'prd' }), 'target-scope-mismatch');
    await refuse(certificate('foreign', { gatewayId: f.otherGateway }), 'target-scope-mismatch');
    await refuse(certificate('missing-provenance', { provenance: [] }), 'invalid-input');
    await refuse(
      certificate('bad-path', { transcriptLocator: '/fixture/../bad' }),
      'invalid-input',
    );
    await refuse(certificate('occupied-id', { sessionId: 'id-a-session' }), 'conflicting-identity');
    await refuse(certificate('a-session', { ownerOrgId: f.orgB }), 'inactive-certifier');
    await writer`delete from public.org_binding_placement where org_id=${f.orgA}`;
    await refuse(certificate('no-placement'), 'not-placed');
    expect(await readCertifiedSessionByKey(host, selector('a-session'), deps)).toEqual({
      status: 'conflict',
    });
    expect(
      await readCertifiedSessionById(
        host,
        { gatewayId: f.gateway, environment: 'dev', ownerOrgId: f.orgA, sessionId: 'id-a-session' },
        deps,
      ),
    ).toEqual({ status: 'conflict' });
    await writer`insert into public.org_binding_placement values (${f.orgA},${f.gateway})`;
    for (const overrides of [
      { canonicalKey: 'x'.repeat(513) },
      { canonicalKey: '\ud800' },
      { sessionId: 'é'.repeat(257) },
      { storageDomainId: 'x'.repeat(201) },
      { provenance: ['x'.repeat(513)] },
      { requestId: 'x'.repeat(201) },
    ])
      await refuse(certificate('bounded', overrides), 'invalid-input');
  });
  it('L05 explicit session grants', async () => {
    const input = certificate('grant');
    await certifySession(host, input, deps);
    const grant = {
      ...selector('grant'),
      requestId: randomUUID(),
      expectedGeneration: '1',
      grantId: 'grant-b',
      granteeOrgId: f.orgB,
      subjectId: 'subject-b',
      resourceType: 'session' as const,
      actions: ['chat.history'],
      fields: ['text'],
      expiresAt: new Date(Date.now() + 3600000).toISOString(),
      certificationReceipt: 'grant-evidence',
      provenance: ['fixture:grant'],
    };
    expect(await certifySessionGrant(host, grant, deps)).toMatchObject({
      status: 'committed',
      receipt: { generation: '2', grantId: 'grant-b' },
    });
    const before = await counts();
    for (const extra of [
      { actions: ['*'] },
      { resourceType: 'definition' },
      { fields: ['*'] },
      { subjectId: '' },
      { expectedGeneration: '0' },
      { granteeOrgId: f.orgA },
      { grantId: 'ambiguous' },
    ]) {
      expect(
        await certifySessionGrant(
          host,
          { ...grant, expectedGeneration: '2', requestId: randomUUID(), ...extra },
          deps,
        ),
      ).toMatchObject({ status: 'refused' });
      expect(await counts()).toEqual(before);
    }
    let reachedFinal = false;
    beforeFinal = async () => {
      reachedFinal = true;
      await reader`select pg_sleep(1.1)`;
    };
    expect(
      await certifySessionGrant(
        host,
        {
          ...grant,
          requestId: randomUUID(),
          expectedGeneration: '2',
          expiresAt: new Date(Date.now() + 1000).toISOString(),
        },
        deps,
      ),
    ).toEqual({ status: 'refused', code: 'invalid-input' });
    beforeFinal = undefined;
    expect(reachedFinal).toBe(true);
    expect(await counts()).toEqual(before);
    await writer`delete from public.org_binding_placement where org_id=${f.orgB}`;
    expect(
      await certifySessionGrant(
        host,
        { ...grant, requestId: randomUUID(), expectedGeneration: '2' },
        deps,
      ),
    ).toEqual({ status: 'refused', code: 'not-placed' });
    expect(await readCertifiedSessionByKey(host, selector('grant'), deps)).toEqual({
      status: 'conflict',
    });
    expect(await certifySessionGrant(host, grant, deps)).toEqual({
      status: 'refused',
      code: 'not-placed',
    });
    expect(await counts()).toEqual(before);
    await writer`insert into public.org_binding_placement values (${f.orgB},${f.gateway})`;
  });
  it('L06 transaction and revocation ordering', async () => {
    // Actual lock wait, independent connections: admission-first then change-first.
    for (const mode of ['certification', 'replay'] as const)
      for (const family of ['channel', 'placement', 'policy', 'policy-removal'] as const) {
        let entered!: () => void, release!: () => void;
        const atBarrier = new Promise<void>((r) => (entered = r)),
          barrier = new Promise<void>((r) => (release = r));
        const input = certificate(`race-${family}`);
        let original;
        if (mode === 'replay')
          original = await certifySession(host, { ...input, expectedGeneration: '1' }, deps);
        if (mode === 'replay') input.expectedGeneration = '1';
        afterLookup = async () => {
          entered();
          await barrier;
        };
        const admitted = certifySession(host, input, deps);
        await atBarrier;
        let done = false;
        const change = (
          family === 'channel'
            ? writer`update public.gateway set channel='prd' where id=${f.gateway}`
            : family === 'placement'
              ? writer`delete from public.org_binding_placement where org_id=${f.orgA}`
              : policyEditor(f.actor, family === 'policy-removal' ? 'DELETE' : 'revoked=true')
        ).then(() => {
          done = true;
        });
        // Query pg_locks rather than sleeping or assuming a pending Promise means a lock.
        let waits = 0;
        for (let i = 0; i < 100; i++) {
          const [r] =
            await reader`select count(*)::int as n from pg_stat_activity where datname=current_database() and wait_event_type='Lock'`;
          if (r.n > 0) {
            waits = r.n;
            break;
          }
        }
        expect(waits).toBeGreaterThan(0);
        expect(done).toBe(false);
        afterLookup = undefined;
        release();
        const result = await admitted;
        expect(result).toMatchObject({ status: 'committed' });
        if (mode === 'replay') expect(result).toEqual(original);
        await change;
        expect(
          await readCertifiedSessionByKey(host, selector(input.canonicalKey), deps),
        ).toMatchObject({ status: family.startsWith('policy') ? 'unavailable' : 'conflict' });
        await refuse(
          input,
          family.startsWith('policy')
            ? 'uncertified-delegate'
            : family === 'channel'
              ? 'target-scope-mismatch'
              : 'not-placed',
        );
        if (family === 'channel')
          await writer`update public.gateway set channel='dev' where id=${f.gateway}`;
        if (family === 'placement')
          await writer`insert into public.org_binding_placement values (${f.orgA},${f.gateway})`;
        await restorePolicy();
      }
    await policyEditor(f.actor, "expires_at=clock_timestamp()+interval '250 milliseconds'");
    beforeFinal = async () => {
      await reader`select pg_sleep(0.3)`;
    };
    await refuse(certificate('expires-before-commit'), 'uncertified-delegate');
    beforeFinal = undefined;
    await restorePolicy();
    beforeFinal = async () => {
      throw new Error('ordinary transaction abort');
    };
    await refuse(certificate('abort'), 'unavailable');
    beforeFinal = undefined;
    const input = certificate('cas');
    await certifySession(host, input, deps);
    const results = await Promise.all(
      [host, host2].map((ctx, i) =>
        certifySession(
          ctx,
          {
            ...input,
            expectedGeneration: '1',
            requestId: randomUUID(),
            storageIncarnation: `cas-${i}`,
          },
          deps,
        ),
      ),
    );
    expect(results.filter((r) => r.status === 'committed')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'refused')).toHaveLength(1);
    expect(results.find((r) => r.status === 'committed')).toMatchObject({
      receipt: { generation: '2' },
    });
    const [durableCas] = await reader.unsafe(
      `select c.generation::text as generation,
      (select count(*)::int from ${schema}.gateway_session_authority_receipts r where r.logical_gateway_id=c.logical_gateway_id and r.environment=c.environment and r.canonical_key=c.canonical_key) as receipts
      from ${schema}.gateway_session_authority c where c.logical_gateway_id=$1 and c.environment='dev' and c.canonical_key='cas'`,
      [f.gateway],
    );
    expect(durableCas).toEqual({ generation: '2', receipts: 2 });
  });
  it('L07 revisions and current reads after restart', async () => {
    const input = certificate('revision');
    await certifySession(host, input, deps);
    const revoke = {
      ...selector('revision'),
      requestId: randomUUID(),
      expectedGeneration: '1',
      certificationReceipt: 'revoke-evidence',
      provenance: ['fixture:revoke'],
    };
    expect(await revokeSessionAuthority(host, revoke, deps)).toMatchObject({
      status: 'committed',
      receipt: { generation: '2', state: 'revoked' },
    });
    await restartReplicas();
    expect(await readCertifiedSessionByKey(host2, selector('revision'), { ...deps })).toEqual({
      status: 'revoked',
    });
    expect(
      await readCertifiedSessionById(
        host2,
        {
          gatewayId: f.gateway,
          environment: 'dev',
          ownerOrgId: f.orgA,
          sessionId: input.sessionId,
        },
        deps,
      ),
    ).toEqual({ status: 'revoked' });
    await refuse(
      { ...input, expectedGeneration: '1', requestId: randomUUID() },
      'stale-generation',
    );
    const recert = {
      ...input,
      expectedGeneration: '2',
      requestId: randomUUID(),
      storageIncarnation: 'new',
    };
    const committed = await certifySession(host2, recert, deps),
      before = await counts();
    expect(committed).toMatchObject({ status: 'committed', receipt: { generation: '3' } });
    expect(await certifySession(host, recert, deps)).toEqual(committed);
    expect(await counts()).toEqual(before);
    expect(await readCertifiedSessionByKey(host2, selector('revision'), deps)).toMatchObject({
      status: 'certified',
      record: { generation: '3', storageIncarnation: 'new' },
    });
    const grantRevoke = {
      ...selector('grant'),
      requestId: randomUUID(),
      expectedGeneration: '2',
      grantId: 'grant-b',
      certificationReceipt: 'grant-revoke',
      provenance: ['fixture:grant-revoke'],
    };
    expect(await revokeSessionAuthority(host, grantRevoke, deps)).toMatchObject({
      status: 'committed',
      receipt: { generation: '3', grantId: 'grant-b' },
    });
    const [durableGrant] = await reader.unsafe(
      `select revoked from ${schema}.gateway_session_authority_grants where canonical_key='grant' and grant_id='grant-b'`,
    );
    expect(durableGrant.revoked).toBe(true);
    await writer.unsafe(
      `update ${schema}.gateway_session_authority set generation=9007199254740993 where canonical_key='revision'`,
    );
    expect(
      await certifySession(
        host,
        { ...input, requestId: randomUUID(), expectedGeneration: '9007199254740993' },
        deps,
      ),
    ).toMatchObject({ status: 'committed', receipt: { generation: '9007199254740994' } });
  });
  it('L08 schema seed and guarded rollback', async () => {
    expect(
      await applyHubMigration(writer, {
        version: '20261222090000',
        body: migration.replaceAll('public.gateway_session_', `${schema}.gateway_session_`),
        ledgerSchema: schema,
      }),
    ).toBe(false);
    expect(await seedGatewaySessionAuthority(writer)).toHaveLength(2);
    const rows = await reader.unsafe(
      `select relname,relrowsecurity,relforcerowsecurity from pg_class where relnamespace=$1::regnamespace and relname like 'gateway_session_%' and relkind='r'`,
      [schema],
    );
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row.relrowsecurity).toBe(true);
      expect(row.relforcerowsecurity).toBe(true);
      const [acl] =
        await reader`select has_table_privilege('anon',${schema + '.' + row.relname},'SELECT') as anon,has_table_privilege('authenticated',${schema + '.' + row.relname},'INSERT') as browser,has_table_privilege('app_ledger',${schema + '.' + row.relname},'SELECT') as ledger`;
      expect(acl).toEqual({ anon: false, browser: false, ledger: false });
      await expect(
        writer.begin(async (tx) => {
          await tx`set local role anon`;
          await tx.unsafe(`select * from ${schema}.${row.relname}`);
        }),
      ).rejects.toThrow('permission denied');
      await expect(
        writer.begin(async (tx) => {
          await tx`set local role authenticated`;
          await tx.unsafe(`delete from ${schema}.${row.relname}`);
        }),
      ).rejects.toThrow('permission denied');
    }
    const undo = rollback.replaceAll('public.gateway_session_', `${schema}.gateway_session_`);
    const before = await counts();
    await expect(writer.begin((tx) => tx.unsafe(undo))).rejects.toThrow();
    expect(await counts()).toEqual(before);
    await expect(
      writer.begin(async (tx) => {
        await tx`select set_config('minion.l1.fixture_undo','approved',true),set_config('minion.l1.live_consumers','present',true),set_config('minion.l1.fixture_schema',${schema},true)`;
        await tx.unsafe(undo);
      }),
    ).rejects.toThrow('without live consumers');
    await expect(
      writer.begin(async (tx) => {
        await tx`select set_config('minion.l1.fixture_undo','approved',true),set_config('minion.l1.live_consumers','none',true),set_config('minion.l1.fixture_schema',${schema},true)`;
        await tx.unsafe(
          `update ${schema}.gateway_session_authority set storage_domain_id='live-evidence'`,
        );
        await tx.unsafe(undo);
      }),
    ).rejects.toThrow('live evidence');
    expect(await counts()).toEqual(before);
    await writer.begin(async (tx) => {
      await tx`select set_config('minion.l1.fixture_undo','approved',true),set_config('minion.l1.live_consumers','none',true),set_config('minion.l1.fixture_schema',${schema},true)`;
      await tx.unsafe(undo);
    });
    expect((await reader`select count(*)::int as n from public.organizations`)[0].n).toBe(2);
    expect((await reader`select count(*)::int as n from public.org_binding_placement`)[0].n).toBe(
      2,
    );
  });
});
