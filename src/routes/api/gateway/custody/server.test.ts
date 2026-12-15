import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ limit: vi.fn(), upsert: vi.fn(), failOn: '' }));
vi.mock('$server/auth/rate-limit', () => ({ checkRateLimit: mocks.limit }));
vi.mock('$server/services/inbox/inbox.service', () => ({ upsertNotification: mocks.upsert }));

const db = new PGlite();
const pg = drizzle(db);
// PGlite returns { rows }; production postgres-js returns the row array.
vi.mock('$server/db/pg-client', () => ({
  getCoreDb: () => ({
    execute: async (statement: Parameters<typeof pg.execute>[0]) => {
      // Review R2-m1: a driver error carries the query parameters, as DrizzleQueryError does.
      const text = JSON.stringify(statement, (_k, v) => (typeof v === 'bigint' ? String(v) : v));
      if (mocks.failOn && text.includes(mocks.failOn)) {
        throw Object.assign(new Error(`Failed query, params: ${text}`), {
          cause: { code: '53300' },
        });
      }
      return (await pg.execute(statement)).rows;
    },
  }),
}));
import { POST } from './+server';
import { POST as claimRoute } from '../whatsapp/claim/+server';

// Synthetic fixture: test org, test gateways and a reserved-looking test number.
const org = '10000000-0000-4000-8000-000000000204';
const pool = '30000000-0000-4000-8000-000000000204';
const legacy = '30000000-0000-4000-8000-000000000205';
const devGw = '30000000-0000-4000-8000-000000000206';
const number = '51900000204';
const otherOrg = '10000000-0000-4000-8000-000000000205';
const otherGw = '30000000-0000-4000-8000-000000000207';
const taskA = {
  node: 'node-a',
  task: 'task-a',
  container: 'ctr-a',
  nonce: 'boot-a',
  release: 'r1',
};
const taskB = {
  node: 'node-b',
  task: 'task-b',
  container: 'ctr-b',
  nonce: 'boot-b',
  release: 'r1',
};

const migration = (file: string) =>
  readFileSync(new URL(`../../../../../supabase/migrations/${file}`, import.meta.url), 'utf8');

async function custody(body: Record<string, unknown>, serverId = 'srv-pool', tenantId = org) {
  const request = new Request('http://localhost/api/gateway/custody', {
    method: 'POST',
    body: JSON.stringify(body),
  });
  const res = (await POST({
    locals: { serverId, tenantCtx: { tenantId } },
    request,
  } as never)) as Response;
  return res.json();
}
const acquire = (holder: object, expectedGeneration = 0, extra: object = {}, serverId?: string) =>
  custody(
    {
      action: 'acquire',
      plugin: 'whatsapp',
      accountId: number,
      providerClaim: number,
      expectedGeneration,
      holder,
      ...extra,
    },
    serverId,
  );
const renew = (holder: object, generation: number) =>
  custody({ action: 'renew', plugin: 'whatsapp', accountId: number, generation, holder });
const release = (holder: object, generation: number) =>
  custody({
    action: 'release',
    plugin: 'whatsapp',
    accountId: number,
    generation,
    holder,
    final: { credential: 7, operation: 3, ledger: 11 },
  });
async function claim(
  serverId: string,
  accountId = number,
  action = 'claim',
  extra: Record<string, unknown> = {},
) {
  const request = new Request('http://localhost/api/gateway/whatsapp/claim', {
    method: 'POST',
    body: JSON.stringify({ action, number, accountId, ...extra }),
  });
  return (
    (await claimRoute({
      locals: { serverId, tenantCtx: { tenantId: org } },
      request,
    } as never)) as Response
  ).json();
}
const row = async () =>
  (
    await db.query<Record<string, unknown>>(
      `select state, generation::int as generation, holder_node_id, holder_task_id,
              holder_container_id, mode from account_custody where environment = 'prd'`,
    )
  ).rows[0];
const claimRow = async () =>
  (await db.query('select gateway_id, account_id from whatsapp_number_claims')).rows;

beforeAll(async () => {
  process.env.ACCOUNT_CUSTODY_ROUTES = '1';
  await db.exec(`
    create role anon; create role authenticated;
    create table public.gateway (id uuid primary key, legacy_server_id text, org_id uuid, name text not null, channel text not null default 'prd');
    create table public.channels (type text, gateway_id uuid, account_id text, tenant_id uuid);
  `);
  await db.exec(migration('20261204120000_whatsapp_number_claims.sql'));
  await db.exec(migration('20261209080000_whatsapp_dev_copies.sql'));
  await db.exec(migration('20261216120000_account_custody.sql'));
  await db.exec(migration('20261216140000_account_custody_placement.sql'));
});
afterAll(() => {
  delete process.env.ACCOUNT_CUSTODY_ROUTES;
  return db.close();
});
beforeEach(async () => {
  vi.clearAllMocks();
  mocks.limit.mockReturnValue(true);
  await db.exec(`truncate account_custody, whatsapp_number_claims, account_custody_target_release,
      account_custody_replicas; delete from gateway;
    delete from channels; insert into channels values ('whatsapp', '${pool}', '${number}', '${org}');
    insert into gateway values ('${otherGw}','srv-other','${otherOrg}','other','prd');
    insert into gateway values ('${pool}','srv-pool','${org}','pool','prd'),
                               ('${legacy}','srv-legacy','${org}','legacy','prd'),
                               ('${devGw}','srv-dev','${org}','dev','dev');`);
});

describe('POST /api/gateway/custody (spec 204 S3-T1)', () => {
  it('first acquire wins generation 1 and stores node, task and container IDs; a second task is refused', async () => {
    expect(await acquire(taskA)).toMatchObject({ outcome: 'acquired', generation: 1 });
    // Same slot number on another task instance: a different holder identity, refused.
    expect(await acquire(taskB)).toMatchObject({ outcome: 'held', generation: 1 });
    expect(await row()).toEqual({
      state: 'held',
      generation: 1,
      holder_node_id: 'node-a',
      holder_task_id: 'task-a',
      holder_container_id: 'ctr-a',
      mode: 'managed',
    });
    // The same task after a reboot has a new nonce: also a different holder.
    expect(await acquire({ ...taskA, nonce: 'boot-a2' })).toMatchObject({ outcome: 'held' });
    expect(await claimRow()).toEqual([{ gateway_id: pool, account_id: number }]);
  });

  it('two account keys sharing one claim in one environment: exactly one wins', async () => {
    expect(await acquire(taskA)).toMatchObject({ outcome: 'acquired' });
    expect(await acquire(taskB, 0, { accountId: 'second-key' })).toMatchObject({
      outcome: 'claim_conflict',
      generation: null,
    });
  });

  it('release then acquire advances generation by exactly one; stale renew, release and acquire are refused', async () => {
    await acquire(taskA);
    expect(await renew(taskA, 2)).toMatchObject({ outcome: 'refused' });
    expect(await release(taskA, 2)).toMatchObject({ outcome: 'refused' });
    expect(await release(taskB, 1)).toMatchObject({ outcome: 'refused' });
    expect(await release(taskA, 1)).toMatchObject({ outcome: 'released' });
    expect(await acquire(taskB, 0)).toMatchObject({ outcome: 'stale_generation', generation: 1 });
    expect(await acquire(taskB, 1)).toMatchObject({ outcome: 'acquired', generation: 2 });
    // The successor still sees the previous holder's final sequences for its restore rule.
    expect(
      (
        await db.query(
          `select final_credential_seq::int as c, final_operation_seq::int as o, final_ledger_seq::int as l from account_custody`,
        )
      ).rows,
    ).toEqual([{ c: 7, o: 3, l: 11 }]);
    expect(await renew(taskA, 1)).toMatchObject({ outcome: 'refused' });
    expect(await renew(taskB, 2)).toMatchObject({ outcome: 'renewed' });
    expect(await release(taskA, 1)).toMatchObject({ outcome: 'refused' });
  });

  it('review R2-m1: a driver error never carries or logs the holder nonce (custody and claim routes)', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.failOn = taskA.nonce;
    try {
      for (const run of [
        () => acquire(taskA),
        () => claim('srv-pool', number, 'claim', { holder: taskA, generation: 1 }),
      ]) {
        const thrown = await run().then(
          () => null,
          (e: unknown) => e,
        );
        expect(thrown).toMatchObject({ status: 503 });
        expect(`${String(thrown)} ${JSON.stringify(thrown)}`).not.toContain(taskA.nonce);
      }
    } finally {
      mocks.failOn = '';
      logged.mockRestore();
    }
    expect(JSON.stringify(logged.mock.calls)).not.toContain(taskA.nonce);
  });

  it('review R2-m4: a WhatsApp release without a final credential sequence is refused', async () => {
    await acquire(taskA);
    for (const final of [undefined, {}, { operation: 3, ledger: 11 }]) {
      await expect(
        custody({
          action: 'release',
          plugin: 'whatsapp',
          accountId: number,
          generation: 1,
          holder: taskA,
          ...(final ? { final } : {}),
        }),
      ).rejects.toMatchObject({ status: 400 });
    }
    expect(await row()).toMatchObject({ state: 'held' });
    expect(await release(taskA, 1)).toMatchObject({ outcome: 'released' });
  });

  it('renewal after expiry: the same instance and generation is accepted, any other instance refused', async () => {
    await acquire(taskA);
    await db.exec(`update account_custody set expires_at = now() - interval '5 minutes'`);
    expect(await renew(taskB, 1)).toMatchObject({ outcome: 'refused' });
    expect(await renew({ ...taskA, container: 'ctr-other' }, 1)).toMatchObject({
      outcome: 'refused',
    });
    // Expiry alone never lets another task acquire.
    expect(await acquire(taskB, 1)).toMatchObject({ outcome: 'held' });
    expect(await renew(taskA, 1)).toMatchObject({ outcome: 'renewed' });
    // With an isolation proof recorded, even the old instance cannot renew.
    await db.exec(`update account_custody set isolation_proof_ref = 'proof-1'`);
    expect(await renew(taskA, 1)).toMatchObject({ outcome: 'refused' });
  });

  it('an expired held row is never offered for placement; a released row is', async () => {
    await acquire(taskA);
    await db.exec(`update account_custody set expires_at = now() - interval '1 hour'`);
    const offered = async () =>
      (await db.query(`select account_id from account_custody_available('prd')`)).rows;
    expect(await offered()).toEqual([]);
    await release(taskA, 1);
    expect(await offered()).toEqual([{ account_id: number }]);
  });

  it('a DEV row and a PRD row for one number coexist; the DEV row never moves the primary claim', async () => {
    expect(await acquire(taskA)).toMatchObject({ outcome: 'acquired' });
    const copy = 'dev-copy-80000000-0000-4000-8000-000000000204';
    expect(await acquire(taskB, 0, { accountId: copy }, 'srv-dev')).toMatchObject({
      outcome: 'acquired',
      generation: 1,
    });
    expect(
      (await db.query('select environment from account_custody order by environment')).rows,
    ).toEqual([{ environment: 'dev' }, { environment: 'prd' }]);
    expect(await claimRow()).toEqual([{ gateway_id: pool, account_id: number }]);
  });

  it('refuses to take a number whose claim an incumbent outside custody holds', async () => {
    expect(await claim('srv-legacy')).toEqual({ claimed: true });
    expect(await acquire(taskA)).toMatchObject({ outcome: 'claim_conflict' });
    expect(await claimRow()).toEqual([{ gateway_id: legacy, account_id: number }]);
  });

  it('claim route: refuses a move outside custody, accepts the holder refresh, refuses release', async () => {
    await acquire(taskA);
    expect(await claim('srv-legacy')).toMatchObject({ claimed: false });
    expect(await claim('srv-pool', 'other-key')).toMatchObject({ claimed: false });
    // The holder's own refresh names its holder tuple and generation.
    expect(await claim('srv-pool', number, 'claim', { holder: taskA, generation: 1 })).toEqual({
      claimed: true,
    });
    // Another task of the same gateway row, or a stale generation, is not the holder.
    expect(await claim('srv-pool')).toMatchObject({ claimed: false });
    expect(
      await claim('srv-pool', number, 'claim', { holder: taskB, generation: 1 }),
    ).toMatchObject({ claimed: false });
    expect(
      await claim('srv-pool', number, 'claim', { holder: taskA, generation: 2 }),
    ).toMatchObject({ claimed: false });
    expect(await claim('srv-pool', number, 'release')).toEqual({ released: false });
    expect(await claimRow()).toEqual([{ gateway_id: pool, account_id: number }]);
  });

  it('never takes over an incumbent claim held on the same gateway row (review 860-M1)', async () => {
    // An unflagged task of the pool gateway holds the number through the legacy claim loop.
    expect(await claim('srv-pool')).toEqual({ claimed: true });
    // A flagged task of the same gateway row must not acquire while that claim exists.
    expect(await acquire(taskA)).toMatchObject({ outcome: 'claim_conflict', generation: null });
    expect(await row()).toBeUndefined();
    expect(await claim('srv-pool')).toEqual({ claimed: true });
    // Explicit handover: the incumbent releases, then custody acquires and the plain
    // gateway refresh no longer counts as the holder.
    expect(await claim('srv-pool', number, 'release')).toEqual({ released: true });
    expect(await acquire(taskA)).toMatchObject({ outcome: 'acquired', generation: 1 });
    expect(await claim('srv-pool')).toMatchObject({ claimed: false });
  });

  it('claim route: an observe row does not make a number custody-managed', async () => {
    await db.exec(`insert into account_custody (org_id, plugin, account_id, environment,
      provider_claim, mode, state, generation) values
      ('${org}', 'whatsapp', '${number}', 'prd', '${number}', 'observe', 'released', 1)`);
    expect(await claim('srv-legacy')).toEqual({ claimed: true });
    expect(await claim('srv-legacy', number, 'release')).toEqual({ released: true });
    // Acquire never converts an observe row.
    expect(await acquire(taskA, 1)).toMatchObject({ outcome: 'observe' });
  });

  it("another org cannot take custody of a number it does not own, and its rows never gate the owner's claim", async () => {
    const foreign = (expectedGeneration = 0) =>
      custody(
        {
          action: 'acquire',
          plugin: 'whatsapp',
          accountId: number,
          providerClaim: number,
          expectedGeneration,
          holder: taskB,
        },
        'srv-other',
        otherOrg,
      );
    expect(await foreign()).toMatchObject({ outcome: 'not_owned', generation: null });
    // A number nobody owns yet (first pairing) is not custody material either.
    await db.exec(`delete from channels`);
    expect(await acquire(taskA)).toMatchObject({ outcome: 'not_owned' });
    await db.exec(`insert into channels values ('whatsapp', '${pool}', '${number}', '${org}');
      insert into account_custody (org_id, plugin, account_id, environment, provider_claim, mode,
        state, generation) values ('${otherOrg}', 'whatsapp', 'x', 'prd', '${number}', 'managed',
        'released', 1)`);
    expect(await claim('srv-legacy')).toEqual({ claimed: true });
  });

  it('rejects incomplete holders and bad bodies; a session caller is refused', async () => {
    await expect(acquire({ node: 'n', task: 't', container: 'c' })).rejects.toMatchObject({
      status: 400,
    });
    await expect(acquire(taskA, 0, { plugin: 'discord' })).rejects.toMatchObject({ status: 400 });
    await expect(acquire(taskA, 0, { providerClaim: 'abc' })).rejects.toMatchObject({
      status: 400,
    });
    const request = new Request('http://localhost/api/gateway/custody', {
      method: 'POST',
      body: '{}',
    });
    await expect(
      POST({ locals: { tenantCtx: { tenantId: org } }, request } as never),
    ).rejects.toMatchObject({ status: 401 });
  });

  it('kill switch off: the route answers 404 and the claim route ignores custody rows (review X-m1)', async () => {
    expect(await claim('srv-pool')).toEqual({ claimed: true });
    await claim('srv-pool', number, 'release');
    expect(await acquire(taskA)).toMatchObject({ outcome: 'acquired', generation: 1 });
    expect(await claim('srv-pool')).toMatchObject({ claimed: false });
    process.env.ACCOUNT_CUSTODY_ROUTES = '0';
    try {
      await expect(renew(taskA, 1)).rejects.toMatchObject({ status: 404 });
      expect(await claim('srv-pool')).toEqual({ claimed: true });
    } finally {
      process.env.ACCOUNT_CUSTODY_ROUTES = '1';
    }
  });
});

describe('placement and drain (spec 204 step 3.3, S3-T3 Hub part)', () => {
  // Synthetic numbers; each is an account of the test org on the pool gateway.
  const numbers = ['51900000214', '51900000224', '51900000234', '51900000244'];
  const at = (task: string, release: string) => ({
    node: `node-${task}`,
    task,
    container: `ctr-${task}`,
    nonce: `boot-${task}`,
    release,
  });
  const take = (holder: object, n: string, expectedGeneration = 0) =>
    custody({
      action: 'acquire',
      plugin: 'whatsapp',
      accountId: n,
      providerClaim: n,
      expectedGeneration,
      holder,
    });
  const place = (holder: object, ready = true, draining = false) =>
    custody({ action: 'place', holder, ready, draining });
  const drain = (holder: object, n: string, generation: number) =>
    custody({ action: 'drain', plugin: 'whatsapp', accountId: n, generation, holder });
  const releaseAt = (holder: object, n: string, generation: number) =>
    custody({
      action: 'release',
      plugin: 'whatsapp',
      accountId: n,
      generation,
      holder,
      final: { credential: 5, operation: 0, ledger: 0 },
    });
  const setTarget = (release: string) =>
    db.query('select account_custody_set_target_release($1, $2)', ['prd', release]);

  beforeEach(async () => {
    for (const n of numbers) {
      await db.query(`insert into channels values ('whatsapp', $1, $2, $3)`, [pool, n, org]);
    }
  });

  it('offers nothing until a target release is recorded, and never to another release', async () => {
    const a = at('a', 'r1');
    expect(await take(a, numbers[0])).toMatchObject({ outcome: 'acquired', generation: 1 });
    await drain(a, numbers[0], 1);
    expect(await releaseAt(a, numbers[0], 1)).toEqual({ outcome: 'released' });
    const c = at('c', 'r2');
    expect(await place(c)).toEqual({ offers: [] });
    await setTarget('r2');
    expect(await place(a)).toEqual({ offers: [] });
    expect(await place(c, false)).toEqual({ offers: [] });
    expect(await place(c, true, true)).toEqual({ offers: [] });
    expect(await place(at('d', 'r2'))).toEqual({
      offers: [
        { plugin: 'whatsapp', accountId: numbers[0], providerClaim: numbers[0], generation: 1 },
      ],
    });
    // Acquire on an older release is refused once a target exists.
    expect(await take(a, numbers[1])).toMatchObject({ outcome: 'not_target_release' });
    expect(await take(c, numbers[1])).toMatchObject({ outcome: 'acquired' });
  });

  it('drain moves held to draining for the holder only; a draining replica is never offered work again this boot', async () => {
    const a = at('a', 'r1');
    expect(await take(a, numbers[0])).toMatchObject({ generation: 1 });
    expect(await drain(at('b', 'r1'), numbers[0], 1)).toEqual({ outcome: 'refused' });
    expect(await drain(a, numbers[0], 2)).toEqual({ outcome: 'refused' });
    expect(await drain(a, numbers[0], 1)).toEqual({ outcome: 'draining' });
    expect(await drain(a, numbers[0], 1)).toEqual({ outcome: 'draining' });
    // Renewal keeps a draining row alive until release.
    expect(
      await custody({
        action: 'renew',
        plugin: 'whatsapp',
        accountId: numbers[0],
        generation: 1,
        holder: a,
      }),
    ).toMatchObject({ outcome: 'renewed' });
    expect(await releaseAt(a, numbers[0], 1)).toEqual({ outcome: 'released' });
    await setTarget('r1');
    expect(await place(a, true, true)).toEqual({ offers: [] });
    // The same boot asking again as "not draining" is still treated as draining.
    expect(await place(a)).toEqual({ offers: [] });
    expect((await place(at('b', 'r1'))).offers).toHaveLength(1);
  });

  it('a roll moves each account exactly once, fewest-first, and never onto an old replica', async () => {
    const oldA = at('a', 'r1');
    const oldB = at('b', 'r1');
    for (const n of numbers.slice(0, 3)) {
      expect(await take(oldA, n)).toMatchObject({ outcome: 'acquired', generation: 1 });
    }
    expect(await take(oldB, numbers[3])).toMatchObject({ outcome: 'acquired', generation: 1 });
    await setTarget('r2');
    const newC = at('c', 'r2');
    const newD = at('d', 'r2');
    // Both new replicas are up before the old ones drain.
    expect(await place(newC)).toEqual({ offers: [] });
    expect(await place(newD)).toEqual({ offers: [] });
    for (const n of numbers.slice(0, 3)) {
      await drain(oldA, n, 1);
      expect(await releaseAt(oldA, n, 1)).toEqual({ outcome: 'released' });
    }
    await drain(oldB, numbers[3], 1);
    expect(await releaseAt(oldB, numbers[3], 1)).toEqual({ outcome: 'released' });

    const moves: string[] = [];
    for (let round = 0; round < 6; round++) {
      for (const replica of [oldB, newC, newD]) {
        for (const offer of (await place(replica)).offers) {
          const got = await take(replica, offer.accountId, offer.generation);
          if (got.outcome === 'acquired') moves.push(`${offer.accountId}->${replica.task}`);
        }
      }
    }
    expect(moves).toHaveLength(4);
    expect(new Set(moves.map((m) => m.split('->')[0])).size).toBe(4);
    expect(moves.some((m) => m.endsWith('->b'))).toBe(false);
    const counts = await db.query<{ task: string; n: number }>(
      `select holder_task_id as task, count(*)::int as n from account_custody
        where state = 'held' group by 1 order by 1`,
    );
    expect(counts.rows).toEqual([
      { task: 'c', n: 2 },
      { task: 'd', n: 2 },
    ]);
    // No rebalancing within a release: nothing more is offered.
    expect(await place(newC)).toEqual({ offers: [] });
  });

  it("another org cannot skew placement or mark this org's replica draining", async () => {
    const a = at('a', 'r1');
    expect(await take(a, numbers[0])).toMatchObject({ generation: 1 });
    await drain(a, numbers[0], 1);
    await releaseAt(a, numbers[0], 1);
    const c = at('c', 'r1');
    expect(await take(c, numbers[1])).toMatchObject({ generation: 1 });
    await setTarget('r1');
    // The other org registers an idle replica and reuses this org's task identity as draining.
    const foreign = (holder: object, draining: boolean) =>
      custody({ action: 'place', holder, ready: true, draining }, 'srv-other', otherOrg);
    await foreign(at('x', 'r1'), false);
    await foreign(c, true);
    expect((await place(c)).offers).toHaveLength(1);
  });

  it('never offers an expired held row', async () => {
    const a = at('a', 'r1');
    expect(await take(a, numbers[0])).toMatchObject({ generation: 1 });
    await db.exec(`update account_custody set expires_at = now() - interval '1 hour'`);
    await setTarget('r1');
    expect(await place(at('b', 'r1'))).toEqual({ offers: [] });
  });
});
