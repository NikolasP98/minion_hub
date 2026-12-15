import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ limit: vi.fn(), failOn: '' }));
vi.mock('$server/auth/rate-limit', () => ({ checkRateLimit: mocks.limit }));

const db = new PGlite();
const pg = drizzle(db);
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

// Synthetic fixture only.
const org = '10000000-0000-4000-8000-000000000204';
const otherOrg = '10000000-0000-4000-8000-000000000205';
const pool = '30000000-0000-4000-8000-000000000204';
const otherGw = '30000000-0000-4000-8000-000000000207';
const number = '51900000204';
const holderA = { node: 'n-a', task: 't-a', container: 'c-a', nonce: 'b-a' };
const holderB = { node: 'n-b', task: 't-b', container: 'c-b', nonce: 'b-b' };
const agent = { kind: 'agent', id: 'agent-synthetic-1' };

const migration = (file: string) =>
  readFileSync(new URL(`../../../../../supabase/migrations/${file}`, import.meta.url), 'utf8');

async function ops(body: Record<string, unknown>, serverId = 'srv-pool', tenantId = org) {
  const res = (await POST({
    locals: { serverId, tenantCtx: { tenantId } },
    request: new Request('http://localhost/api/gateway/operations', {
      method: 'POST',
      body: JSON.stringify({ plugin: 'whatsapp', accountId: number, ...body }),
    }),
  } as never)) as Response;
  return res.json();
}
const rec = (holder: object, generation: number, opId: string, state: string, result?: object) =>
  ops({ action: 'record', holder, generation, opId, principal: agent, state, result });
const custodySql = (fn: string, args: unknown[]) => db.query(`select * from ${fn}`, args);
const acquire = (holder: object, expected: number) =>
  custodySql(`account_custody_acquire($1,'whatsapp',$2,'prd',$2,$3,$4::jsonb,$5,30)`, [
    org,
    number,
    pool,
    JSON.stringify(holder),
    expected,
  ]);
const release = (holder: object, generation: number) =>
  custodySql(`account_custody_release($1,'whatsapp',$2,'prd',$3::jsonb,$4,'{}'::jsonb)`, [
    org,
    number,
    JSON.stringify(holder),
    generation,
  ]);

beforeAll(async () => {
  process.env.ACCOUNT_CUSTODY_ROUTES = '1';
  await db.exec(`
    create role anon; create role authenticated;
    create table public.gateway (id uuid primary key, legacy_server_id text, org_id uuid, name text not null, channel text not null default 'prd');
  `);
  await db.exec(migration('20261204120000_whatsapp_number_claims.sql'));
  await db.exec(migration('20261209080000_whatsapp_dev_copies.sql'));
  await db.exec(migration('20261216120000_account_custody.sql'));
  await db.exec(migration('20261216150000_account_operations.sql'));
  await db.exec(`insert into gateway values ('${pool}','srv-pool','${org}','pool','prd'),
    ('${otherGw}','srv-other','${otherOrg}','other','prd')`);
});
afterAll(() => {
  delete process.env.ACCOUNT_CUSTODY_ROUTES;
  return db.close();
});
beforeEach(async () => {
  mocks.limit.mockReturnValue(true);
  await db.exec('truncate account_custody, whatsapp_number_claims, account_operations');
  await acquire(holderA, 0);
});

describe('POST /api/gateway/operations (spec 204 S3-T6, Hub part)', () => {
  it('review R2-m1: a driver error never carries or logs the holder nonce', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.failOn = 'boot-a';
    try {
      const thrown = await rec(
        { node: 'node-a', task: 'task-a', container: 'ctr-a', nonce: 'boot-a' },
        1,
        'op-r2m1-0001',
        'reserved',
      ).then(
        () => null,
        (e: unknown) => e,
      );
      expect(thrown).toMatchObject({ status: 503 });
      expect(`${String(thrown)} ${JSON.stringify(thrown)}`).not.toContain('boot-a');
    } finally {
      mocks.failOn = '';
      logged.mockRestore();
    }
    expect(JSON.stringify(logged.mock.calls)).not.toContain('boot-a');
  });

  it('a retried operation ID returns the stored outcome and is never a new send', async () => {
    expect(await rec(holderA, 1, 'op-00000001', 'dispatched')).toMatchObject({
      outcome: 'recorded',
      state: 'dispatched',
    });
    // Retry after a dropped response: the record says it was dispatched; do not send again.
    expect(await rec(holderA, 1, 'op-00000001', 'reserved')).toMatchObject({
      outcome: 'exists',
      state: 'dispatched',
    });
    expect(await rec(holderA, 1, 'op-00000001', 'settled', { messageId: 'm-1' })).toMatchObject({
      outcome: 'recorded',
      state: 'settled',
      result: { messageId: 'm-1' },
    });
    expect(await rec(holderA, 1, 'op-00000001', 'dispatched')).toMatchObject({
      outcome: 'exists',
      state: 'settled',
    });
  });

  it('only the current holder at its generation writes', async () => {
    expect(await rec(holderB, 1, 'op-00000002', 'queued')).toMatchObject({ outcome: 'fenced' });
    expect(await rec(holderA, 2, 'op-00000002', 'queued')).toMatchObject({ outcome: 'fenced' });
    expect(
      await ops(
        {
          action: 'record',
          holder: holderA,
          generation: 1,
          opId: 'op-00000002',
          principal: agent,
          state: 'queued',
        },
        'srv-other',
        otherOrg,
      ),
    ).toMatchObject({ outcome: 'fenced' });
  });

  it('after a holder change: queued rows move once in admission order, unsettled dispatches become uncertain', async () => {
    await rec(holderA, 1, 'op-queued-1', 'queued');
    await rec(holderA, 1, 'op-forward-reserved', 'reserved');
    await rec(holderA, 1, 'op-dispatched', 'dispatched');
    await rec(holderA, 1, 'op-forward-undone', 'reserved');
    // Graceful release records the undispatched forward as queued.
    expect(await rec(holderA, 1, 'op-forward-undone', 'queued')).toMatchObject({
      outcome: 'recorded',
      state: 'queued',
    });
    await release(holderA, 1);
    await acquire(holderB, 1);

    const taken = await ops({ action: 'take-over', holder: holderB, generation: 2 });
    expect(taken.queued.map((q: { opId: string }) => q.opId)).toEqual([
      'op-queued-1',
      'op-forward-undone',
    ]);
    expect(taken.queued[0].principal).toEqual(agent);
    expect(await ops({ action: 'lookup', opId: 'op-dispatched' })).toMatchObject({
      state: 'uncertain',
    });
    expect(await ops({ action: 'lookup', opId: 'op-forward-reserved' })).toMatchObject({
      state: 'uncertain',
    });
    // An uncertain row is never sent automatically.
    expect(await rec(holderB, 2, 'op-dispatched', 'reserved')).toMatchObject({
      outcome: 'exists',
      state: 'uncertain',
    });
    // B sends each queued row once under its own generation.
    expect(await rec(holderB, 2, 'op-queued-1', 'reserved')).toMatchObject({
      outcome: 'recorded',
      generation: 2,
    });
    expect(await rec(holderB, 2, 'op-queued-1', 'dispatched')).toMatchObject({
      outcome: 'recorded',
    });
    expect(await rec(holderB, 2, 'op-queued-1', 'reserved')).toMatchObject({
      outcome: 'exists',
      state: 'dispatched',
    });
    // The old holder can no longer touch anything.
    expect(await rec(holderA, 1, 'op-forward-undone', 'dispatched')).toMatchObject({
      outcome: 'fenced',
    });
  });

  it('lookup answers a retry on any replica of the org and nothing for another org', async () => {
    await rec(holderA, 1, 'op-00000003', 'dispatched');
    expect(await ops({ action: 'lookup', opId: 'op-00000003' })).toEqual({
      state: 'dispatched',
      generation: 1,
      result: null,
    });
    expect(await ops({ action: 'lookup', opId: 'op-00000003' }, 'srv-other', otherOrg)).toEqual({
      state: null,
    });
  });

  it('a DEV holder never reads or touches the PRD record of the same operation', async () => {
    const devGw = '30000000-0000-4000-8000-000000000206';
    await db.exec(
      `insert into gateway values ('${devGw}','srv-dev','${org}','dev','dev') on conflict do nothing`,
    );
    await rec(holderA, 1, 'op-00000006', 'dispatched');
    await custodySql(`account_custody_acquire($1,'whatsapp',$2,'dev',$2,$3,$4::jsonb,0,30)`, [
      org,
      number,
      devGw,
      JSON.stringify(holderB),
    ]);
    const dev = (body: Record<string, unknown>) => ops(body, 'srv-dev');
    expect(await dev({ action: 'lookup', opId: 'op-00000006' })).toEqual({ state: null });
    expect(
      await dev({
        action: 'record',
        holder: holderB,
        generation: 1,
        opId: 'op-00000006',
        principal: agent,
        state: 'queued',
      }),
    ).toMatchObject({ outcome: 'recorded', state: 'queued' });
    expect(await ops({ action: 'lookup', opId: 'op-00000006' })).toMatchObject({
      state: 'dispatched',
    });
  });

  it('rejects bad bodies and starts nothing as settled or uncertain', async () => {
    expect(await rec(holderA, 1, 'op-00000004', 'settled')).toMatchObject({ outcome: 'invalid' });
    await expect(rec(holderA, 1, 'short', 'queued')).rejects.toMatchObject({ status: 400 });
    await expect(
      ops({
        action: 'record',
        holder: holderA,
        generation: 1,
        opId: 'op-00000005',
        principal: { kind: 'root', id: 'x' },
        state: 'queued',
      }),
    ).rejects.toMatchObject({ status: 400 });
    const request = new Request('http://localhost/x', { method: 'POST', body: '{}' });
    await expect(POST({ locals: {}, request } as never)).rejects.toMatchObject({ status: 401 });
  });

  it('a concurrent first record of one op_id returns exists, not a 500 (review 864-m1)', async () => {
    // The trigger plays the other request: its insert lands between this call's existence
    // check and its own insert, as when a retry races a dropped response.
    await db.exec(`
      create function test_race() returns trigger language plpgsql as $$
      begin
        if pg_trigger_depth() = 1 then
          insert into account_operations (org_id, plugin, account_id, op_id, environment,
            generation, principal, state)
          values (new.org_id, new.plugin, new.account_id, new.op_id, new.environment,
            new.generation, new.principal, 'dispatched');
        end if;
        return new;
      end $$;
      create trigger test_race before insert on account_operations
        for each row execute function test_race();
    `);
    try {
      expect(await rec(holderA, 1, 'op-00000009', 'queued')).toMatchObject({
        outcome: 'exists',
        state: 'dispatched',
      });
    } finally {
      await db.exec('drop trigger test_race on account_operations; drop function test_race();');
    }
  });

  it('stores only message id and error code as the result (review 864-m3)', async () => {
    await expect(
      rec(holderA, 1, 'op-00000010', 'queued', { messageId: 'm-1', text: 'hello' }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(rec(holderA, 1, 'op-00000010', 'queued', { messageId: 42 })).rejects.toMatchObject(
      { status: 400 },
    );
    expect(
      await rec(holderA, 1, 'op-00000010', 'queued', { messageId: 'm-1', errorCode: 'E1' }),
    ).toMatchObject({ outcome: 'recorded', result: { messageId: 'm-1', errorCode: 'E1' } });
  });

  it('kill switch off: the route answers 404 (review X-m1)', async () => {
    process.env.ACCOUNT_CUSTODY_ROUTES = '';
    try {
      await expect(rec(holderA, 1, 'op-00000011', 'queued')).rejects.toMatchObject({
        status: 404,
      });
    } finally {
      process.env.ACCOUNT_CUSTODY_ROUTES = '1';
    }
  });
});
