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
const ROLLBACK = new URL(
  '../../../supabase/scripts/2026-12-15-spec204-logical-binding-rollback.sql',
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
    await owner`insert into org_binding_placement (org_id, gateway_id, placed_by) values
      (${ORG_A}, ${GATEWAY}, 'synthetic-operator'), (${ORG_B}, ${GATEWAY}, 'synthetic-operator')`;
    // A live health lease alone does not place an org: placement is its own record.
    await owner`insert into gateway_lease (org_id, channel, gateway_id, expires_at)
      values (${ORG_UNPLACED}, 'prd', ${GATEWAY}, now() + interval '5 minutes')`;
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
    // AS-IS, unchanged from master: the legacy response serves the shared account twice and
    // the Gateway keeps the last one. The whole body is pinned, not only its keys.
    const legacy = await hydrate(null, { tenantCtx: {}, serverId: 'legacy-server' });
    expect(legacy.status).toBe(200);
    expect(Object.keys(legacy.body)).toEqual(['channels']);
    const projection = {
      enabled: true,
      allowFrom: [],
      groupAllowFrom: [],
      requireMention: true,
      replies: 'none',
      settings: {},
      authRef: null,
    };
    const item = (type: string, accountId: string, orgId: string) => ({
      accountId,
      type,
      orgId,
      ownerProfileId: null,
      projection,
      aiEnabled: true,
    });
    const order = (a: { type: string; accountId: string; orgId: string }, b: typeof a) =>
      `${a.type}:${a.accountId}:${a.orgId}`.localeCompare(`${b.type}:${b.accountId}:${b.orgId}`);
    expect([...legacy.body.channels].sort(order)).toEqual(
      [
        item('telegram', 'shared-1', ORG_A),
        item('whatsapp', 'a-own', ORG_A),
        item('telegram', 'shared-1', ORG_B),
        item('discord', 'b-own', ORG_B),
      ].sort(order),
    );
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

  it('a channel import and a concurrent single-channel edit both commit without a deadlock', async () => {
    await fixture.owner`insert into channels (id, tenant_id, gateway_id, type, label, account_id)
      values ('ch-a-x', ${ORG_A}, ${GATEWAY}, 'telegram', 'A x', 'a-x'),
        ('ch-a-y', ${ORG_A}, ${GATEWAY}, 'telegram', 'A y', 'a-y')`;
    const before = await revisions();
    const importer = postgres(fixture.url.href, { max: 1, prepare: false, onnotice: () => {} });
    const editor = postgres(fixture.url.href, { max: 1, prepare: false, onnotice: () => {} });
    try {
      // The import shape of writeChannelRows: X, then (later) Y, in one transaction.
      const imported = importer
        .begin(async (tx) => {
          await tx`update channels set require_mention = false where id = 'ch-a-x'`;
          await tx`select pg_sleep(1)`;
          await tx`update channels set require_mention = false where id = 'ch-a-y'`;
        })
        .then(
          () => 'committed',
          (caught: { code?: string }) => caught.code ?? String(caught),
        );
      await new Promise((resolve) => setTimeout(resolve, 300));
      // A single-channel edit of Y (channel.service / pairing approval), autocommit.
      const edited = editor`update channels set enabled = false where id = 'ch-a-y'`.then(
        () => 'committed',
        (caught: { code?: string }) => caught.code ?? String(caught),
      );
      expect(await Promise.all([imported, edited])).toEqual(['committed', 'committed']);
    } finally {
      await importer.end({ timeout: 5 });
      await editor.end({ timeout: 5 });
    }
    expect((await revisions())[ORG_A]).toBe(before[ORG_A] + 3);
    await fixture.owner`delete from channels where id in ('ch-a-x', 'ch-a-y')`;
  });

  it('an update that changes nothing the Gateway receives does not bump the revision', async () => {
    const before = await revisions();
    await fixture.owner`update channels set last_seen_at = now(), reconnect_count = reconnect_count + 1,
      status = 'active', updated_at = now() where tenant_id = ${ORG_A}`;
    await fixture.owner`update org_agent_runtime set updated_at = now() where org_id = ${ORG_B}`;
    // An idempotent upsert of the same agent policy commits and moves nothing.
    expect(await writeOrgAgent(scope(ORG_A, agentsRevision), 'main', { model: 'a' })).toBe(
      before[ORG_A],
    );
    expect(await revisions()).toEqual(before);
  });

  it('a non-bypass app writer under the org setting still writes channels and bumps the revision', async () => {
    const before = await revisions();
    const [role] = await fixture.owner<{ rolbypassrls: boolean; rolsuper: boolean }[]>`
      select rolbypassrls, rolsuper from pg_roles where rolname = 'app_ledger'`;
    expect(role).toEqual({ rolbypassrls: false, rolsuper: false });
    await fixture.owner.begin(async (tx) => {
      await tx`set local role app_ledger`;
      await tx`select set_config('app.current_org_id', ${ORG_B}, true)`;
      const updated = await tx`update channels set require_mention = false where id = 'ch-b-own'
        returning id`;
      expect(updated).toHaveLength(1);
    });
    expect((await revisions())[ORG_B]).toBe(before[ORG_B] + 1);
    // The same role still cannot read the revision table itself.
    const denied = await fixture.owner
      .begin(async (tx) => {
        await tx`set local role app_ledger`;
        await tx`select 1 from gateway_org_revision`;
      })
      .then(
        () => 'read',
        (caught: { code?: string }) => caught.code,
      );
    expect(denied).toBe('42501');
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
        and tablename in ('org_binding_placement', 'gateway_org_revision', 'org_agent_runtime',
          'org_cron_jobs')
        and qual ilike '%current_org_id%' and with_check ilike '%current_org_id%' order by 1`;
    expect(policies.map((p) => p.tablename)).toEqual([
      'gateway_org_revision',
      'org_agent_runtime',
      'org_binding_placement',
      'org_cron_jobs',
    ]);
    for (const table of [
      'gateway_workload_identity',
      'org_binding_placement',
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

  it('rolls back with the undo script, keeps channel writes working and re-applies cleanly', async () => {
    const present = async () =>
      fixture.owner<{ tables: number; triggers: number; functions: number }[]>`
        select
          (select count(*)::int from pg_class where relnamespace = 'public'::regnamespace and relname in
            ('gateway_workload_identity', 'org_binding_placement', 'gateway_org_revision',
             'gateway_family_cutover', 'org_agent_runtime', 'org_cron_jobs')) as tables,
          (select count(*)::int from pg_trigger where tgname like 'spec204_org_revision%') as triggers,
          (select count(*)::int from pg_proc where proname like 'spec204_%') as functions`;
    expect(await present()).toEqual([{ tables: 6, triggers: 10, functions: 2 }]);
    await fixture.owner.begin((tx) => tx.unsafe(readFileSync(ROLLBACK, 'utf8')));
    expect(await present()).toEqual([{ tables: 0, triggers: 0, functions: 0 }]);
    // Channel, binding and plugin writes work with the triggers gone.
    await fixture.owner`update channels set enabled = true where id = 'ch-b-own'`;
    await fixture.owner`insert into plugin_org_disabled (org_id, gateway_id, plugin_id)
      values (${ORG_A}, ${GATEWAY}, 'after-rollback')`;
    await fixture.owner`delete from channel_bindings where tenant_id = ${ORG_A}`;
    // Re-apply exactly as the deploy runs it; the triggers bump again.
    await fixture.owner.begin((tx) => tx.unsafe(readFileSync(MIGRATION, 'utf8')));
    expect(await present()).toEqual([{ tables: 6, triggers: 10, functions: 2 }]);
    await fixture.owner`update channels set enabled = false where id = 'ch-b-own'`;
    expect(await revisions()).toEqual({ [ORG_B]: 1 });
  });
});
