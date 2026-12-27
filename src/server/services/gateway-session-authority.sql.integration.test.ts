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
  type SessionReceipt,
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
const hostB = Object.freeze({ replica: 'B' });
const readOnlyHostA = Object.freeze({ replica: 'read-only-A' });
const readOnlyHostB = Object.freeze({ replica: 'read-only-B' });
const inactiveHost = Object.freeze({ replica: 'inactive' });
const adminHost = Object.freeze({ replica: 'ordinary-admin' });
const serviceHost = Object.freeze({ replica: 'service-origin' });
const foreignHost = Object.freeze({ replica: 'other-target' });
const identities = new WeakMap<
  object,
  { actorId: string; gatewayId: string; environment: 'dev' | 'prd' }
>([
  [host, { actorId: f.actor, gatewayId: f.gateway, environment: 'dev' }],
  [host2, { actorId: f.actor, gatewayId: f.gateway, environment: 'dev' }],
  [delegateHost, { actorId: f.delegate, gatewayId: f.gateway, environment: 'dev' }],
  [hostB, { actorId: f.actorB, gatewayId: f.gateway, environment: 'dev' }],
  [readOnlyHostA, { actorId: f.readOnlyA, gatewayId: f.gateway, environment: 'dev' }],
  [readOnlyHostB, { actorId: f.readOnlyB, gatewayId: f.gateway, environment: 'dev' }],
  [inactiveHost, { actorId: f.inactive, gatewayId: f.gateway, environment: 'dev' }],
  [adminHost, { actorId: f.ordinaryAdmin, gatewayId: f.gateway, environment: 'dev' }],
  [serviceHost, { actorId: f.serviceActor, gatewayId: f.gateway, environment: 'dev' }],
  [foreignHost, { actorId: f.actor, gatewayId: f.otherGateway, environment: 'prd' }],
]);
const loadSql = (file: string) => readFileSync(file, 'utf8');
const fixtureKeys = [
  'a-session',
  'b-session',
  'legacy-held',
  'definition-only',
  'replay-persona',
  'wrong-owner',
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
interface FixtureCertificate {
  gatewayId: string;
  environment: 'dev' | 'prd';
  ownerOrgId: string;
  canonicalKey: string;
  sessionId: string;
  requestId: string;
  expectedGeneration: string;
  storageDomainId: string;
  storageIncarnation: string;
  transcriptLocator: string;
  personalOwnerProfileId: string | null;
  state: 'certified' | 'held' | 'revoked';
  certificationReceipt: string;
  provenance: string[];
}
function certificate(
  key = 'a-session',
  overrides: Partial<FixtureCertificate> & Record<string, unknown> = {},
): FixtureCertificate {
  return {
    gatewayId: f.gateway,
    environment: 'dev' as const,
    ownerOrgId: f.orgA,
    canonicalKey: key,
    sessionId: `id-${key}`,
    requestId: randomUUID(),
    expectedGeneration: '0',
    storageDomainId: 'fixture-domain',
    storageIncarnation: 'fixture-boot-a',
    transcriptLocator: `/fixture/${key}.jsonl`,
    personalOwnerProfileId: null,
    state: 'certified' as const,
    certificationReceipt: `evidence-${key}`,
    provenance: [`fixture:${key}`],
    ...overrides,
  };
}
function selector(key: string, ownerOrgId: string = f.orgA) {
  return {
    gatewayId: f.gateway,
    environment: 'dev' as const,
    ownerOrgId,
    canonicalKey: key,
  };
}
function idSelector(input: ReturnType<typeof certificate>) {
  return {
    gatewayId: input.gatewayId,
    environment: input.environment,
    ownerOrgId: input.ownerOrgId,
    sessionId: input.sessionId,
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
async function tenantState(org: string) {
  const [row] = await reader.unsafe(
    `select
    (select coalesce(jsonb_agg(to_jsonb(c) order by canonical_key)::text,'[]') from ${schema}.gateway_session_authority c where owner_org_id=$1) as certificates,
    (select coalesce(jsonb_agg(to_jsonb(g) order by canonical_key,grant_id)::text,'[]') from ${schema}.gateway_session_authority_grants g where owner_org_id=$1) as grants,
    (select coalesce(jsonb_agg(to_jsonb(r) order by request_id)::text,'[]') from ${schema}.gateway_session_authority_receipts r where owner_org_id=$1) as receipts`,
    [org],
  );
  return row;
}
async function predecessorState() {
  const state: Record<string, string> = {};
  for (const table of [
    'public.organizations',
    'public.profiles',
    'public.organization_members',
    'public.member_roles',
    'public.org_roles',
    'public.permission_rules',
    'public.gateway',
    'public.org_binding_placement',
    `${schema}.fixture_policy`,
    `${schema}.fixture_definition_shares`,
  ]) {
    const [row] = await reader.unsafe(
      `select coalesce(jsonb_agg(to_jsonb(t) order by to_jsonb(t)::text)::text,'[]') as value from ${table} t`,
    );
    state[table] = row.value;
  }
  return state;
}
let bBaseline: Awaited<ReturnType<typeof tenantState>>;
let bInput: ReturnType<typeof certificate>;
let heldInput: ReturnType<typeof certificate>;
async function expectBUnchanged() {
  expect(await tenantState(f.orgB)).toEqual(bBaseline);
}
async function expectBothReads(
  input: ReturnType<typeof certificate>,
  status: string,
  context: object = host,
  idStatus = status,
) {
  const before = await counts();
  const { gatewayId, environment, ownerOrgId, canonicalKey } = input;
  expect(
    await readCertifiedSessionByKey(
      context,
      { gatewayId, environment, ownerOrgId, canonicalKey },
      deps,
    ),
  ).toEqual({ status });
  expect(await readCertifiedSessionById(context, idSelector(input), deps)).toEqual({
    status: idStatus,
  });
  expect(await counts()).toEqual(before);
}
async function expectDurableCertificate(
  input: ReturnType<typeof certificate>,
  generation: string,
  certifierId: string,
  delegationRef: string | null,
  last: { requestId: string; requestDigest: string },
) {
  const [row] = await reader.unsafe(
    `select to_jsonb(c)||jsonb_build_object('generation',generation::text) as value
    from ${schema}.gateway_session_authority c where logical_gateway_id=$1 and environment=$2 and canonical_key=$3`,
    [input.gatewayId, input.environment, input.canonicalKey],
  );
  expect(row.value).toEqual({
    logical_gateway_id: input.gatewayId,
    environment: input.environment,
    canonical_key: input.canonicalKey,
    session_id: input.sessionId,
    owner_org_id: input.ownerOrgId,
    personal_owner_profile_id: input.personalOwnerProfileId,
    storage_domain_id: input.storageDomainId,
    storage_incarnation: input.storageIncarnation,
    transcript_locator: input.transcriptLocator,
    generation,
    state: input.state,
    certification_receipt: input.certificationReceipt,
    certifier_id: certifierId,
    delegation_ref: delegationRef,
    provenance: input.provenance,
    last_request_id: last.requestId,
    last_request_digest: last.requestDigest,
  });
}
async function expectDurableReceipt(receipt: SessionReceipt, expected: Record<string, unknown>) {
  const [policy] = await reader.unsafe(
    `select policy_id,revision::text from ${schema}.fixture_policy where actor_id=$1`,
    [receipt.certifierId],
  );
  expect(receipt).toEqual({
    ...expected,
    requestDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
    certifierPolicyId: policy.policy_id,
    certifierPolicyRevision: policy.revision,
    policyCheckedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/),
    committedAt: receipt.policyCheckedAt,
  });
  const [row] = await reader.unsafe(
    `select to_jsonb(r)||jsonb_build_object('generation',generation::text) as value
    from ${schema}.gateway_session_authority_receipts r where logical_gateway_id=$1 and environment=$2 and request_id=$3`,
    [receipt.gatewayId, receipt.environment, receipt.requestId],
  );
  expect(row.value).toEqual({
    logical_gateway_id: receipt.gatewayId,
    environment: receipt.environment,
    request_id: receipt.requestId,
    request_digest: receipt.requestDigest,
    owner_org_id: receipt.ownerOrgId,
    canonical_key: receipt.canonicalKey,
    generation: receipt.generation,
    result: receipt,
  });
}
function expectedReceipt(
  input: ReturnType<typeof certificate>,
  certifierId: string,
  delegationRef: string | null,
) {
  return {
    version: 1,
    operation: 'certifySession',
    requestId: input.requestId,
    gatewayId: input.gatewayId,
    environment: input.environment,
    ownerOrgId: input.ownerOrgId,
    canonicalKey: input.canonicalKey,
    sessionId: input.sessionId,
    generation: '1',
    state: input.state,
    certificationReceipt: input.certificationReceipt,
    certifierId,
    delegationRef,
    provenance: input.provenance,
  };
}
async function refuse(input: ReturnType<typeof certificate>, code: string, context: object = host) {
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
    create table ${schema}.fixture_definition_shares(owner_org_id uuid,grantee_org_id uuid,definition_id text,
      subject_id text,actions text[],agent_selector text,peer_selector text,operation_selector text);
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
    [f.actorB, 'owner', null],
  ])
    await writer.unsafe(
      `insert into ${schema}.fixture_policy values ($1,1,$2,$3,$4,'dev',$7::text[],$5,$6,false,clock_timestamp()-interval '1 hour',clock_timestamp()+interval '1 hour')`,
      [
        `policy-${kind}-${actor}`,
        actor,
        actor === f.actorB ? f.orgB : f.orgA,
        f.gateway,
        kind,
        ref,
        fixtureKeys,
      ],
    );
  await writer.unsafe(
    `insert into ${schema}.fixture_definition_shares values ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [
      f.orgA,
      f.orgB,
      'shared-definition',
      'subject-b',
      ['definition.view'],
      f.agentSelector,
      f.peerSelector,
      f.operationSelector,
    ],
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
    const seeded = await seedGatewaySessionAuthority(writer);
    expect(
      seeded.map(({ agentSelector, peerSelector, operationSelector }) => ({
        agentSelector,
        peerSelector,
        operationSelector,
      })),
    ).toEqual(
      Array(2).fill({
        agentSelector: f.agentSelector,
        peerSelector: f.peerSelector,
        operationSelector: f.operationSelector,
      }),
    );
    expect(new Set(seeded.map((row) => row.orgId)).size).toBe(2);
    expect(new Set(seeded.map((row) => row.sessionId)).size).toBe(2);
    expect(new Set(seeded.map((row) => row.storageIncarnation)).size).toBe(2);
    bInput = certificate(seeded[1].canonicalKey, {
      ownerOrgId: f.orgB,
      sessionId: seeded[1].sessionId,
      storageIncarnation: seeded[1].storageIncarnation,
      personalOwnerProfileId: f.actorB,
    });
    const bResult = await certifySession(hostB, bInput, deps);
    expect(bResult.status).toBe('committed');
    if (bResult.status !== 'committed') throw new Error('B positive control did not commit');
    await expectDurableReceipt(bResult.receipt, expectedReceipt(bInput, f.actorB, null));
    await expectDurableCertificate(bInput, '1', f.actorB, null, bResult.receipt);
    const bKey = await readCertifiedSessionByKey(
      hostB,
      selector(bInput.canonicalKey, f.orgB),
      deps,
    );
    const bId = await readCertifiedSessionById(hostB, idSelector(bInput), deps);
    expect(bKey).toEqual(bId);
    expect(bKey).toMatchObject({
      status: 'certified',
      record: {
        ownerOrgId: f.orgB,
        sessionId: bInput.sessionId,
        storageIncarnation: bInput.storageIncarnation,
        generation: '1',
        grants: [],
      },
    });
    bBaseline = await tenantState(f.orgB);

    const input = certificate();
    const result = await certifySession(host, input, deps);
    expect(result).toMatchObject({
      status: 'committed',
      receipt: { version: 1, generation: '1', ownerOrgId: f.orgA },
    });
    if (result.status !== 'committed') throw new Error('A positive control did not commit');
    await expectDurableReceipt(result.receipt, expectedReceipt(input, f.actor, null));
    await expectDurableCertificate(input, '1', f.actor, null, result.receipt);
    const key = await readCertifiedSessionByKey(host, selector(input.canonicalKey), deps);
    const id = await readCertifiedSessionById(host, idSelector(input), deps);
    expect(key).toEqual(id);
    expect(
      await readCertifiedSessionById(
        host,
        { ...idSelector(input), sessionId: input.canonicalKey },
        deps,
      ),
    ).toEqual({ status: 'unavailable' });
    expect(key).toMatchObject({
      status: 'certified',
      record: {
        canonicalKey: input.canonicalKey,
        sessionId: input.sessionId,
        transcriptLocator: input.transcriptLocator,
        storageIncarnation: input.storageIncarnation,
        generation: '1',
        lastRequestId: input.requestId,
        grants: [],
      },
    });
    heldInput = certificate('legacy-held', {
      state: 'held',
      storageIncarnation: 'fixture-legacy-unknown',
    });
    const held = await certifySession(host, heldInput, deps);
    expect(held.status).toBe('committed');
    if (held.status !== 'committed') throw new Error('Held legacy fixture did not commit');
    await expectDurableReceipt(held.receipt, expectedReceipt(heldInput, f.actor, null));
    await expectDurableCertificate(heldInput, '1', f.actor, null, held.receipt);
    await expectBothReads(heldInput, 'held');
    await expectBUnchanged();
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
    await expectBUnchanged();
  });
  it('L03 owner and delegate admission', async () => {
    const delegatedInput = certificate('delegate');
    const delegated = await certifySession(delegateHost, delegatedInput, deps);
    expect(delegated).toMatchObject({
      status: 'committed',
      receipt: { delegationRef: 'fixture-delegation' },
    });
    if (delegated.status !== 'committed')
      throw new Error('Delegate positive control did not commit');
    await expectDurableReceipt(
      delegated.receipt,
      expectedReceipt(delegatedInput, f.delegate, 'fixture-delegation'),
    );
    await expectDurableCertificate(
      delegatedInput,
      '1',
      f.delegate,
      'fixture-delegation',
      delegated.receipt,
    );
    const personaReplay = certificate('replay-persona');
    expect(await certifySession(host, personaReplay, deps)).toMatchObject({ status: 'committed' });
    for (const [context, code, owner] of [
      [{ ...host }, 'inactive-certifier', f.orgA],
      [{}, 'inactive-certifier', f.orgA],
      [inactiveHost, 'inactive-certifier', f.orgA],
      [readOnlyHostA, 'uncertified-delegate', f.orgA],
      [readOnlyHostB, 'uncertified-delegate', f.orgB],
      [adminHost, 'uncertified-delegate', f.orgA],
      [serviceHost, 'uncertified-delegate', f.orgA],
      [
        { actorType: 'service', actorId: f.serviceActor, gatewayId: f.gateway },
        'inactive-certifier',
        f.orgA,
      ],
    ] as const) {
      // Correct canonical membership/host for each persona; no implicit designation.
      await refuse(certificate('copy', { ownerOrgId: owner }), code, context);
      await refuse(owner === f.orgB ? bInput : personaReplay, code, context);
    }
    await writer`update public.profiles set deletion_pending=true where id=${f.actor}`;
    await refuse(certificate('inactive'), 'inactive-certifier');
    await refuse(personaReplay, 'inactive-certifier');
    await writer`update public.profiles set deletion_pending=false where id=${f.actor}`;
    for (const change of [
      'revoked=true',
      "expires_at=clock_timestamp()-interval '1 second'",
      "not_before=clock_timestamp()+interval '1 hour'",
      "gateway_id='" + f.otherGateway + "'",
      "canonical_keys=ARRAY['another-resource']",
      "actions=ARRAY['readCertifiedSessionByKey']::text[]",
      'DELETE',
    ]) {
      await policyEditor(f.actor, change);
      await refuse(certificate('bad-policy'), 'uncertified-delegate');
      await refuse(personaReplay, 'uncertified-delegate');
      await restorePolicy();
    }
    await policyEditor(f.delegate, 'delegation_ref=null');
    await refuse(certificate('delegate'), 'uncertified-delegate', delegateHost);
    await refuse(delegatedInput, 'uncertified-delegate', delegateHost);
    await policyEditor(f.delegate, "delegation_ref='fixture-delegation'");
    await refuse(
      certificate('delegate', { delegationRef: 'fixture-new-delegate' }),
      'invalid-input',
      delegateHost,
    );
    expect(await certifySession(delegateHost, delegatedInput, deps)).toEqual(delegated);
    await expectBUnchanged();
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
    await refuse(
      certificate('a-session', { ownerOrgId: f.orgB, expectedGeneration: '1' }),
      'conflicting-identity',
      hostB,
    );
    await expectBothReads(certificate('a-session', { ownerOrgId: f.orgB }), 'conflict', hostB);
    await refuse(
      certificate('occupied-id', { sessionId: bInput.sessionId }),
      'conflicting-identity',
    );
    await expectBothReads(certificate('a-session', { environment: 'prd' }), 'conflict');
    await expectBothReads(certificate('a-session', { gatewayId: f.otherGateway }), 'conflict');
    const foreign = certificate('foreign', { gatewayId: f.otherGateway, environment: 'prd' });
    await refuse(foreign, 'not-placed', foreignHost);
    await expectBothReads(
      { ...foreign, sessionId: 'id-a-session' },
      'conflict',
      foreignHost,
      'unavailable',
    );
    // F1: public mutation wrappers must resolve typed refusal before touching authority.
    for (const expectedGeneration of [
      'invalid',
      '',
      '-1',
      '+1',
      '01',
      '00',
      '1.0',
      '1e3',
      ' 1',
      '1 ',
      '0x10',
      '1_000',
      '9223372036854775808',
      '9'.repeat(200),
    ]) {
      const inputs = [
        { mutate: certifySession, input: certificate('bounded', { expectedGeneration }) },
        {
          mutate: certifySessionGrant,
          input: {
            ...selector('a-session'),
            requestId: randomUUID(),
            expectedGeneration,
            certificationReceipt: 'fixture-invalid-generation',
            provenance: ['fixture:bounded'],
            grantId: 'bounded-grant',
            granteeOrgId: f.orgB,
            subjectId: 'subject-b',
            resourceType: 'session',
            actions: ['chat.history'],
            fields: ['text'],
            expiresAt: '2030-01-01T00:00:00Z',
          },
        },
        {
          mutate: revokeSessionAuthority,
          input: {
            ...selector('a-session'),
            requestId: randomUUID(),
            expectedGeneration,
            certificationReceipt: 'fixture-invalid-generation',
            provenance: ['fixture:bounded'],
          },
        },
      ];
      for (const { mutate, input } of inputs) {
        const before = await counts();
        await expect(mutate(host, input, deps)).resolves.toEqual({
          status: 'refused',
          code: 'invalid-input',
        });
        expect(await counts()).toEqual(before);
      }
    }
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
    await expectBUnchanged();
  });
  it('L05 explicit session grants', async () => {
    const input = certificate('grant');
    const initial = await certifySession(host, input, deps);
    if (initial.status !== 'committed') throw new Error('Grant owner fixture did not commit');
    await expectDurableReceipt(initial.receipt, expectedReceipt(input, f.actor, null));
    await expectDurableCertificate(input, '1', f.actor, null, initial.receipt);
    const definitionInput = certificate('definition-only');
    expect(await certifySession(host, definitionInput, deps)).toMatchObject({
      status: 'committed',
    });
    const [definition] = await reader.unsafe(
      `select to_jsonb(d) as value from ${schema}.fixture_definition_shares d`,
    );
    expect(definition.value).toEqual({
      owner_org_id: f.orgA,
      grantee_org_id: f.orgB,
      definition_id: 'shared-definition',
      subject_id: 'subject-b',
      actions: ['definition.view'],
      agent_selector: f.agentSelector,
      peer_selector: f.peerSelector,
      operation_selector: f.operationSelector,
    });
    const definitionBefore = await counts();
    await expectBothReads({ ...definitionInput, ownerOrgId: f.orgB }, 'conflict', hostB);
    const definitionOwner = await readCertifiedSessionByKey(
      host,
      selector('definition-only'),
      deps,
    );
    expect(definitionOwner).toMatchObject({
      status: 'certified',
      record: { ownerOrgId: f.orgA, grants: [] },
    });
    const definitionGrants = await reader.unsafe(
      `select * from ${schema}.gateway_session_authority_grants where canonical_key='definition-only'`,
    );
    expect(definitionGrants).toHaveLength(0);
    expect(await counts()).toEqual(definitionBefore);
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
    const granted = await certifySessionGrant(host, grant, deps);
    expect(granted).toMatchObject({
      status: 'committed',
      receipt: { generation: '2', grantId: 'grant-b' },
    });
    if (granted.status !== 'committed') throw new Error('Explicit grant did not commit');
    await expectDurableReceipt(granted.receipt, {
      ...expectedReceipt(input, f.actor, null),
      operation: 'certifySessionGrant',
      requestId: grant.requestId,
      generation: '2',
      grantId: grant.grantId,
      certificationReceipt: grant.certificationReceipt,
      provenance: grant.provenance,
    });
    await expectDurableCertificate(input, '2', f.actor, null, granted.receipt);
    const [persistedGrant] = await reader.unsafe(
      `select to_jsonb(g)||jsonb_build_object('expires_at',
      to_char(expires_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) as value
      from ${schema}.gateway_session_authority_grants g where logical_gateway_id=$1 and environment='dev' and canonical_key='grant' and grant_id=$2`,
      [f.gateway, grant.grantId],
    );
    expect(persistedGrant.value).toEqual({
      logical_gateway_id: f.gateway,
      environment: 'dev',
      canonical_key: 'grant',
      grant_id: grant.grantId,
      owner_org_id: f.orgA,
      grantee_org_id: f.orgB,
      subject_id: grant.subjectId,
      resource_type: 'session',
      actions: grant.actions,
      fields: grant.fields,
      expires_at: grant.expiresAt,
      revoked: false,
      certification_receipt: grant.certificationReceipt,
    });
    const grantKey = await readCertifiedSessionByKey(host, selector('grant'), deps);
    const grantId = await readCertifiedSessionById(host, idSelector(input), deps);
    expect(grantKey).toEqual(grantId);
    expect(grantKey).toMatchObject({
      status: 'certified',
      record: {
        generation: '2',
        ownerOrgId: f.orgA,
        sessionId: input.sessionId,
        storageDomainId: input.storageDomainId,
        storageIncarnation: input.storageIncarnation,
        transcriptLocator: input.transcriptLocator,
        grants: [
          {
            grantId: grant.grantId,
            ownerOrgId: f.orgA,
            granteeOrgId: f.orgB,
            subjectId: grant.subjectId,
            resourceType: 'session',
            actions: grant.actions,
            fields: grant.fields,
            revoked: false,
            certificationReceipt: grant.certificationReceipt,
          },
        ],
      },
    });
    const replayBefore = await counts();
    expect(await certifySessionGrant(host2, grant, deps)).toEqual(granted);
    expect(await counts()).toEqual(replayBefore);
    const wrongOwnerBefore = await counts();
    expect(
      await certifySessionGrant(
        hostB,
        { ...grant, ownerOrgId: f.orgB, requestId: randomUUID(), expectedGeneration: '2' },
        deps,
      ),
    ).toEqual({ status: 'refused', code: 'conflicting-identity' });
    expect(
      await certifySessionGrant(
        host,
        { ...grant, canonicalKey: 'bounded', requestId: randomUUID(), expectedGeneration: '0' },
        deps,
      ),
    ).toEqual({ status: 'refused', code: 'unknown-resource' });
    expect(await counts()).toEqual(wrongOwnerBefore);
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
    await expectBothReads(input, 'conflict');
    await expectBothReads(bInput, 'conflict', hostB);
    expect(await certifySessionGrant(host, grant, deps)).toEqual({
      status: 'refused',
      code: 'not-placed',
    });
    expect(await counts()).toEqual(before);
    await writer`insert into public.org_binding_placement values (${f.orgB},${f.gateway})`;
    const [definitionAfter] = await reader.unsafe(
      `select to_jsonb(d) as value from ${schema}.fixture_definition_shares d`,
    );
    expect(definitionAfter).toEqual(definition);
    await expectBUnchanged();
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
        if (result.status !== 'committed')
          throw new Error('Admission-first operation did not commit');
        const [historical] = await reader.unsafe(
          `select result from ${schema}.gateway_session_authority_receipts where request_id=$1`,
          [input.requestId],
        );
        expect(historical.result).toEqual(result.receipt);
        if (family === 'channel') await expectBothReads(bInput, 'conflict', hostB);

        expect(
          await readCertifiedSessionByKey(host, selector(input.canonicalKey), deps),
        ).toMatchObject({ status: family.startsWith('policy') ? 'unavailable' : 'conflict' });
        await expectBothReads(input, family.startsWith('policy') ? 'unavailable' : 'conflict');
        await expectBUnchanged();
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
    await expectBUnchanged();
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
    await expectBothReads(heldInput, 'held', host2);
    const heldBefore = await counts();
    expect(
      await certifySessionGrant(
        host,
        {
          ...selector('legacy-held'),
          requestId: randomUUID(),
          expectedGeneration: '1',
          grantId: 'held-grant',
          granteeOrgId: f.orgB,
          subjectId: 'subject-b',
          resourceType: 'session',
          actions: ['chat.history'],
          fields: ['text'],
          expiresAt: '2030-01-01T00:00:00Z',
          certificationReceipt: 'fixture-held',
          provenance: ['fixture:legacy-held'],
        },
        deps,
      ),
    ).toEqual({ status: 'refused', code: 'held-resource' });
    expect(await counts()).toEqual(heldBefore);
    await refuse(
      { ...input, expectedGeneration: '1', requestId: randomUUID() },
      'stale-generation',
    );
    const recert = {
      ...input,
      expectedGeneration: '2',
      requestId: randomUUID(),
      storageIncarnation: 'new',
      transcriptLocator: '/fixture/revision-recertified.jsonl',
    };
    const committed = await certifySession(host2, recert, deps),
      before = await counts();
    expect(committed).toMatchObject({ status: 'committed', receipt: { generation: '3' } });
    expect(await certifySession(host, recert, deps)).toEqual(committed);
    expect(await counts()).toEqual(before);
    const currentKey = await readCertifiedSessionByKey(host2, selector('revision'), deps);
    const currentId = await readCertifiedSessionById(host2, idSelector(recert), deps);
    expect(currentKey).toEqual(currentId);
    expect(currentKey).toMatchObject({
      status: 'certified',
      record: {
        generation: '3',
        storageIncarnation: 'new',
        transcriptLocator: '/fixture/revision-recertified.jsonl',
      },
    });
    if (committed.status !== 'committed') throw new Error('Recertification did not commit');
    await expectDurableCertificate(recert, '3', f.actor, null, committed.receipt);
    await expectDurableReceipt(committed.receipt, {
      ...expectedReceipt(recert, f.actor, null),
      generation: '3',
    });
    const grantRevoke = {
      ...selector('grant'),
      requestId: randomUUID(),
      expectedGeneration: '2',
      grantId: 'grant-b',
      certificationReceipt: 'grant-revoke',
      provenance: ['fixture:grant-revoke'],
    };
    const [grantBefore] =
      await reader.unsafe(`select to_jsonb(g) as value from ${schema}.gateway_session_authority_grants g
      where canonical_key='grant' and grant_id='grant-b'`);
    const revokedGrant = await revokeSessionAuthority(host, grantRevoke, deps);
    expect(revokedGrant).toMatchObject({
      status: 'committed',
      receipt: { generation: '3', grantId: 'grant-b' },
    });
    if (revokedGrant.status !== 'committed') throw new Error('Grant revocation did not commit');
    const [durableGrant] =
      await reader.unsafe(`select to_jsonb(g) as value from ${schema}.gateway_session_authority_grants g
      where canonical_key='grant' and grant_id='grant-b'`);
    expect(durableGrant.value).toEqual({
      ...grantBefore.value,
      revoked: true,
      certification_receipt: grantRevoke.certificationReceipt,
    });
    await expectDurableCertificate(certificate('grant'), '3', f.actor, null, revokedGrant.receipt);
    await expectDurableReceipt(revokedGrant.receipt, {
      ...expectedReceipt(certificate('grant'), f.actor, null),
      operation: 'revokeSessionAuthority',
      requestId: grantRevoke.requestId,
      generation: '3',
      grantId: 'grant-b',
      certificationReceipt: grantRevoke.certificationReceipt,
      provenance: grantRevoke.provenance,
    });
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
    await expectBUnchanged();
  });
  it('L08 schema seed and guarded rollback', async () => {
    const predecessorBefore = await predecessorState();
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
    expect(await predecessorState()).toEqual(predecessorBefore);
    expect((await reader`select count(*)::int as n from public.organizations`)[0].n).toBe(2);
    expect((await reader`select count(*)::int as n from public.org_binding_placement`)[0].n).toBe(
      2,
    );
  });
});
