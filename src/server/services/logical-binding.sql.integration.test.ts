import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  openOperatorNativeChild,
  type OperatorNativeChild,
} from '$server/test-utils/operator-native-child';

/**
 * Spec 204 S2-T2 on a disposable loopback PostgreSQL (a restored baseline child, synthetic
 * non-FACES orgs only). Two replicas of one logical binding are two workload bearers calling
 * the real hydration route; writers are the real services. No Gateway process runs here: the
 * v2 consumer is a separate minion-ai change.
 */
const MIGRATION = new URL(
  '../../../supabase/migrations/20261215120000_spec204_logical_binding.sql',
  import.meta.url,
);
let service: postgres.Sql;
let coreDb: unknown;
const GATEWAY = randomUUID();
vi.mock('$server/db/pg-pool', async (load) => ({
  ...(await load<typeof import('$server/db/pg-pool')>()),
  getPgClient: () => service,
}));
vi.mock('$server/db/pg-client', () => ({ getCoreDb: () => coreDb }));
vi.mock('$server/services/gateway.pg.service', () => ({ resolveGatewayId: async () => GATEWAY }));
vi.mock('$server/services/entitlements.service', () => ({
  isEnforced: () => false,
  orgAllowsForConfig: async () => true,
}));
const { GET } = await import('../../routes/api/internal/channels/resolved/+server');
const binding = await import('./logical-binding.service');
const { BindingRefusal, switchFamily, writeOrgAgent, writeOrgCronJob } = binding;

const ORG_A = randomUUID();
const ORG_B = randomUUID();
const ORG_UNPLACED = randomUUID();
const replica1 = randomBytes(24).toString('hex');
const replica2 = randomBytes(24).toString('hex');
const sha = (t: string) => createHash('sha256').update(t).digest('hex');

async function hydrate(bearer: string | null, locals: Record<string, unknown> = {}) {
  const request = new Request('http://localhost/api/internal/channels/resolved', {
    headers: bearer ? { authorization: `Bearer ${bearer}` } : {},
  });
  try {
    const response = (await GET({ locals, request } as never)) as Response;
    return { status: response.status, body: await response.json() };
  } catch (caught) {
    return { status: (caught as { status: number }).status, body: null };
  }
}

describe('spec204 logical binding against PostgreSQL', () => {
  let fixture: OperatorNativeChild;
  const revisions = async () =>
    Object.fromEntries(
      (
        await fixture.owner<{ org_id: string; revision: string }[]>`
          select org_id, revision from gateway_org_revision where gateway_id = ${GATEWAY}`
      ).map((r) => [r.org_id, Number(r.revision)]),
    );
  const scope = (orgId: string, cutoverRevision: number) => ({
    orgId,
    gatewayId: GATEWAY,
    cutoverRevision,
  });
  const refusal = (promise: Promise<unknown>) =>
    promise.then(
      () => 'committed',
      (caught) => (caught instanceof BindingRefusal ? caught.code : String(caught)),
    );
  let agentsRevision = 0;
  let cronRevision = 0;

  beforeAll(async () => {
    fixture = await openOperatorNativeChild('binding');
    const owner = fixture.owner;
    // The migration exactly as the deploy runs it: one transaction (its `set local` needs one).
    await owner.begin((tx) => tx.unsafe(readFileSync(MIGRATION, 'utf8')));
    service = postgres(fixture.url.href, { max: 4, prepare: false, onnotice: () => undefined });
    coreDb = drizzle(service);
    await owner`insert into organizations (id, name) values
      (${ORG_A}, 'Synthetic A'), (${ORG_B}, 'Synthetic B'), (${ORG_UNPLACED}, 'Synthetic C')`;
    await owner`insert into gateway (id, name, url, org_id)
      values (${GATEWAY}, 'logical', 'ws://127.0.0.1:1', ${ORG_A})`;
    await owner`insert into gateway_lease (org_id, channel, gateway_id, expires_at) values
      (${ORG_A}, 'prd', ${GATEWAY}, now() + interval '5 minutes'),
      (${ORG_B}, 'prd', ${GATEWAY}, now() + interval '5 minutes')`;
    // Both orgs claim the same Telegram account; each also has one account of its own.
    await owner`insert into channels (id, tenant_id, gateway_id, type, label, account_id) values
      ('ch-a-shared', ${ORG_A}, ${GATEWAY}, 'telegram', 'A shared', 'shared-1'),
      ('ch-a-own', ${ORG_A}, ${GATEWAY}, 'whatsapp', 'A own', 'a-own'),
      ('ch-b-shared', ${ORG_B}, ${GATEWAY}, 'telegram', 'B shared', 'shared-1'),
      ('ch-b-own', ${ORG_B}, ${GATEWAY}, 'discord', 'B own', 'b-own')`;
    await owner`insert into gateway_workload_identity (gateway_id, label, token_sha256) values
      (${GATEWAY}, 'replica-1', ${sha(replica1)}), (${GATEWAY}, 'replica-2', ${sha(replica2)})`;
  });

  afterAll(async () => {
    await service?.end({ timeout: 5 }).catch(() => undefined);
    await fixture?.close();
  });

  it('two replicas of one binding read the same snapshot and the same revision per org', async () => {
    const one = await hydrate(replica1);
    const two = await hydrate(replica2);
    expect(one.status).toBe(200);
    expect(two).toEqual(one);
    expect(one.body.version).toBe(2);
    expect(one.body.gatewayId).toBe(GATEWAY);
    const byOrg = Object.fromEntries(one.body.orgs.map((o: { orgId: string }) => [o.orgId, o]));
    expect(byOrg[ORG_A].revision).toBe((await revisions())[ORG_A]);
    expect(byOrg[ORG_B].revision).toBe((await revisions())[ORG_B]);
    expect(byOrg[ORG_A].revision).toBeGreaterThan(0);
  });

  it('parks a channel account two orgs claim and serves each org only its own accounts', async () => {
    const { body } = await hydrate(replica1);
    expect(body.parked).toEqual([{ family: 'channel', selector: 'telegram:shared-1' }]);
    const keys = (orgId: string) =>
      body.orgs
        .find((o: { orgId: string }) => o.orgId === orgId)
        .channels.map((c: { type: string; accountId: string; orgId: string }) => [
          `${c.type}:${c.accountId}`,
          c.orgId,
        ]);
    expect(keys(ORG_A)).toEqual([['whatsapp:a-own', ORG_A]]);
    expect(keys(ORG_B)).toEqual([['discord:b-own', ORG_B]]);
    // AS-IS: the legacy response serves the shared account twice; the Gateway keeps the last one.
    const legacy = await hydrate(null, { tenantCtx: {}, serverId: 'legacy-server' });
    expect(legacy.status).toBe(200);
    expect(
      legacy.body.channels
        .filter((c: { accountId: string }) => c.accountId === 'shared-1')
        .map((c: { orgId: string }) => c.orgId)
        .sort(),
    ).toEqual([ORG_A, ORG_B].sort());
  });

  it('collides agent and job selectors across A and B without crossing orgs', async () => {
    agentsRevision = await switchFamily(GATEWAY, 'agents', 'canonical', 0);
    cronRevision = await switchFamily(GATEWAY, 'cron', 'canonical', 0);
    await writeOrgAgent(scope(ORG_A, agentsRevision), 'main', { model: 'a' });
    await writeOrgAgent(scope(ORG_B, agentsRevision), 'main', { model: 'b' });
    await writeOrgCronJob(scope(ORG_A, cronRevision), 'daily', {
      agentId: 'main',
      schedule: '0 8 * * *',
      enabled: true,
    });
    await writeOrgCronJob(scope(ORG_B, cronRevision), 'daily', {
      agentId: 'main',
      schedule: '0 9 * * *',
      enabled: false,
    });
    const { body } = await hydrate(replica2);
    const org = (id: string) => body.orgs.find((o: { orgId: string }) => o.orgId === id);
    expect(org(ORG_A).agents).toEqual([{ agentId: 'main', policy: { model: 'a' } }]);
    expect(org(ORG_B).agents).toEqual([{ agentId: 'main', policy: { model: 'b' } }]);
    expect(org(ORG_A).jobs).toEqual([
      { jobId: 'daily', agentId: 'main', schedule: '0 8 * * *', enabled: true },
    ]);
    expect(org(ORG_B).jobs).toEqual([
      { jobId: 'daily', agentId: 'main', schedule: '0 9 * * *', enabled: false },
    ]);
    expect(body.parked).toHaveLength(1);
  });

  it('bumps only the changed org revision for every scoped write, deletes included', async () => {
    const step = async (change: () => Promise<unknown>, bumped: string) => {
      const before = await revisions();
      const returned = await change();
      const after = await revisions();
      expect(after[bumped]).toBe(before[bumped] + 1);
      for (const other of [ORG_A, ORG_B].filter((o) => o !== bumped))
        expect(after[other]).toBe(before[other]);
      if (typeof returned === 'number') expect(returned).toBe(after[bumped]);
    };
    await step(() => writeOrgCronJob(scope(ORG_A, cronRevision), 'daily', null), ORG_A);
    await step(() => writeOrgAgent(scope(ORG_B, agentsRevision), 'main', { model: 'b2' }), ORG_B);
    await step(
      () => fixture.owner`update channels set enabled = false where id = 'ch-b-own'`,
      ORG_B,
    );
    await step(
      () => fixture.owner`insert into channel_bindings (tenant_id, channel_id, match_kind, agent_id)
        values (${ORG_A}, 'ch-a-own', 'catchall', 'main')`,
      ORG_A,
    );
    await step(
      () => fixture.owner`insert into plugin_org_disabled (org_id, gateway_id, plugin_id)
        values (${ORG_B}, ${GATEWAY}, 'synthetic-plugin')`,
      ORG_B,
    );
    await step(() => fixture.owner`delete from channels where id = 'ch-a-own'`, ORG_A);
    // A replica sees each committed revision with the content it belongs to.
    const { body } = await hydrate(replica1);
    const a = body.orgs.find((o: { orgId: string }) => o.orgId === ORG_A);
    expect(a.revision).toBe((await revisions())[ORG_A]);
    expect(a.channels).toEqual([]);
    expect(a.jobs).toEqual([]);
  });

  it('refuses every write without authority and commits and bumps nothing', async () => {
    const before = await revisions();
    const rows = async () =>
      fixture.owner`select org_id, agent_id, policy from org_agent_runtime order by 1, 2`;
    const agentsBefore = await rows();
    expect(
      await refusal(writeOrgAgent(scope(ORG_UNPLACED, agentsRevision), 'main', { model: 'c' })),
    ).toBe('not-placed');
    expect(
      await refusal(writeOrgAgent(scope(ORG_A, agentsRevision - 1), 'main', { model: 'x' })),
    ).toBe('stale-cutover');
    // A's job may not name an agent only B has.
    await writeOrgAgent(scope(ORG_B, agentsRevision), 'b-only', {});
    expect(
      await refusal(
        writeOrgCronJob(scope(ORG_A, cronRevision), 'steal', {
          agentId: 'b-only',
          schedule: '* * * * *',
          enabled: true,
        }),
      ),
    ).toBe('unknown-agent');
    await writeOrgAgent(scope(ORG_B, agentsRevision), 'b-only', null);
    const mid = await revisions();
    agentsRevision = await switchFamily(GATEWAY, 'agents', 'held', agentsRevision);
    expect(await refusal(writeOrgAgent(scope(ORG_A, agentsRevision), 'main', { model: 'x' }))).toBe(
      'family-held',
    );
    agentsRevision = await switchFamily(GATEWAY, 'agents', 'incumbent', agentsRevision);
    expect(await refusal(writeOrgAgent(scope(ORG_A, agentsRevision), 'main', { model: 'x' }))).toBe(
      'family-incumbent',
    );
    // A stale operator switch is refused too.
    expect(await refusal(switchFamily(GATEWAY, 'agents', 'canonical', agentsRevision - 1))).toBe(
      'stale-cutover',
    );
    expect(await revisions()).toEqual(mid);
    expect(before[ORG_A]).toBe(mid[ORG_A]);
    expect(await rows()).toEqual(agentsBefore);
  });

  it('a write racing a switch to held commits nothing once the switch commits', async () => {
    agentsRevision = await switchFamily(GATEWAY, 'agents', 'canonical', agentsRevision);
    const before = await revisions();
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const lockTaken = new Promise<void>((resolve) => (locked = resolve));
    // The operator switch holds the cutover row while the writer starts.
    const switching = fixture.owner.begin(async (tx) => {
      await tx`select 1 from gateway_family_cutover
        where gateway_id = ${GATEWAY} and family = 'agents' for update`;
      locked();
      await released;
      await tx`update gateway_family_cutover set mode = 'held', revision = revision + 1
        where gateway_id = ${GATEWAY} and family = 'agents'`;
    });
    await lockTaken;
    const write = refusal(writeOrgAgent(scope(ORG_A, agentsRevision), 'main', { model: 'race' }));
    // Give the writer time to block on the row lock, then commit the switch.
    await new Promise((resolve) => setTimeout(resolve, 200));
    release();
    await switching;
    expect(await write).toBe('family-held');
    expect(await revisions()).toEqual(before);
    agentsRevision += 1;
  });

  it('refuses a revoked or unknown workload and leaves the legacy token path unchanged', async () => {
    await fixture.owner`update gateway_workload_identity set revoked_at = now()
      where token_sha256 = ${sha(replica2)}`;
    expect((await hydrate(replica2)).status).toBe(401);
    expect((await hydrate(randomBytes(24).toString('hex'))).status).toBe(401);
    expect((await hydrate(null)).status).toBe(401);
    expect((await hydrate(replica1)).status).toBe(200);
    const legacy = await hydrate(replica1, { tenantCtx: {}, serverId: 'legacy-server' });
    expect(Object.keys(legacy.body)).toEqual(['channels']);
  });

  it('gives browser roles no access to the new tables or the revision function', async () => {
    // The org-keyed tables carry the house org policy; it grants nothing without a table grant.
    const policies = await fixture.owner<{ tablename: string }[]>`
      select tablename from pg_policies where schemaname = 'public'
        and tablename in ('gateway_org_revision', 'org_agent_runtime', 'org_cron_jobs')
        and qual ilike '%current_org_id%' and with_check ilike '%current_org_id%' order by 1`;
    expect(policies.map((p) => p.tablename)).toEqual([
      'gateway_org_revision',
      'org_agent_runtime',
      'org_cron_jobs',
    ]);
    for (const table of [
      'gateway_workload_identity',
      'gateway_org_revision',
      'gateway_family_cutover',
      'org_agent_runtime',
      'org_cron_jobs',
    ]) {
      for (const role of ['anon', 'authenticated']) {
        const [row] = await fixture.owner<{ select: boolean; insert: boolean; rls: boolean }[]>`
          select has_table_privilege(${role}, ${'public.' + table}, 'select') as select,
            has_table_privilege(${role}, ${'public.' + table}, 'insert') as insert,
            (select relrowsecurity from pg_class where oid = ${'public.' + table}::regclass) as rls`;
        expect({ table, role, ...row }).toEqual({
          table,
          role,
          select: false,
          insert: false,
          rls: true,
        });
      }
    }
    for (const role of ['anon', 'authenticated']) {
      const [row] = await fixture.owner<{ execute: boolean }[]>`
        select has_function_privilege(${role},
          'public.spec204_bump_org_revision(uuid, uuid)', 'execute') as execute`;
      expect(row.execute).toBe(false);
    }
  });
});
