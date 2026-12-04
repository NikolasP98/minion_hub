import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ limit: vi.fn() }));
vi.mock('$server/auth/rate-limit', () => ({ checkRateLimit: mocks.limit }));

const db = new PGlite();
const pg = drizzle(db);
// PGlite returns { rows }; production postgres-js returns the row array.
vi.mock('$server/db/pg-client', () => ({
  getCoreDb: () => ({
    execute: async (statement: Parameters<typeof pg.execute>[0]) =>
      (await pg.execute(statement)).rows,
  }),
}));
import { POST } from './+server';

const org = '10000000-0000-4000-8000-000000000001';
const faces = '30000000-0000-4000-8000-000000000001';
const fallback = '30000000-0000-4000-8000-000000000002';
const number = '+51 900 000 738';

const as = (serverId: string) => ({ serverId, tenantCtx: { tenantId: org } });
async function call(body: unknown, locals: Record<string, unknown> = as('srv-faces')) {
  const request = new Request('http://localhost/api/gateway/whatsapp/claim', {
    method: 'POST',
    body: JSON.stringify(body),
  });
  return (await POST({ locals, request } as never)) as Response;
}
const claim = async (serverId: string, accountId: string) =>
  (await call({ action: 'claim', number, accountId }, as(serverId))).json();

beforeAll(async () => {
  await db.exec(`
    create role anon; create role authenticated;
    create table public.gateway (id uuid primary key, legacy_server_id text, org_id uuid, name text not null);
  `);
  // The real migration, so the primary key under test is the one production gets.
  await db.exec(
    readFileSync(
      new URL(
        '../../../../../../supabase/migrations/20261204120000_whatsapp_number_claims.sql',
        import.meta.url,
      ),
      'utf8',
    ),
  );
});
afterAll(() => db.close());
beforeEach(async () => {
  vi.clearAllMocks();
  mocks.limit.mockReturnValue(true);
  await db.exec(`truncate whatsapp_number_claims; delete from gateway;
    insert into gateway values ('${faces}','srv-faces','${org}','faces'),
                               ('${fallback}','srv-default','${org}','default');`);
});

describe('POST /api/gateway/whatsapp/claim', () => {
  it('two gateways claiming one number at once: exactly one wins, the other learns the holder', async () => {
    const [a, b] = await Promise.all([
      claim('srv-faces', '51900000738'),
      claim('srv-default', 'default'),
    ]);
    expect([a.claimed, b.claimed].filter(Boolean)).toHaveLength(1);
    const loser = a.claimed ? b : a;
    expect(loser.holder).toEqual(
      a.claimed
        ? { gateway: 'faces', accountId: '51900000738' }
        : { gateway: 'default', accountId: 'default' },
    );
    const rows = await db.query('select number from whatsapp_number_claims');
    expect(rows.rows).toEqual([{ number: '51900000738' }]);
  });

  it('the holder claiming again keeps the claim (a restart is not a conflict)', async () => {
    expect(await claim('srv-faces', '51900000738')).toEqual({ claimed: true });
    expect(await claim('srv-faces', '51900000738')).toEqual({ claimed: true });
  });

  it('another account in the SAME gateway is refused too', async () => {
    await claim('srv-faces', '51900000738');
    expect(await claim('srv-faces', 'default')).toEqual({
      claimed: false,
      holder: { gateway: 'faces', accountId: '51900000738' },
    });
  });

  it('a pairing rename in the same gateway moves the claim; another gateway cannot use fromAccountId', async () => {
    await claim('srv-faces', 'default');
    const stolen = await call(
      { action: 'claim', number, accountId: '+51900000738', fromAccountId: 'default' },
      as('srv-default'),
    );
    expect((await stolen.json()).claimed).toBe(false);
    const moved = await call({
      action: 'claim',
      number,
      accountId: '+51900000738',
      fromAccountId: 'default',
    });
    expect(await moved.json()).toEqual({ claimed: true });
    const rows = await db.query('select account_id from whatsapp_number_claims');
    expect(rows.rows).toEqual([{ account_id: '+51900000738' }]);
  });

  it('release frees the number only for the holder', async () => {
    await claim('srv-faces', '51900000738');
    const other = await call(
      { action: 'release', number, accountId: 'default' },
      as('srv-default'),
    );
    expect(await other.json()).toEqual({ released: false });
    const mine = await call({ action: 'release', number, accountId: '51900000738' });
    expect(await mine.json()).toEqual({ released: true });
    expect(await claim('srv-default', 'default')).toEqual({ claimed: true });
  });

  it("another org's holder is refused without naming its gateway or account", async () => {
    const otherOrg = '10000000-0000-4000-8000-000000000002';
    await db.exec(
      `insert into gateway values ('30000000-0000-4000-8000-000000000003','srv-other','${otherOrg}','acme');`,
    );
    expect(
      await (
        await call(
          { action: 'claim', number, accountId: 'acme-wa' },
          { serverId: 'srv-other', tenantCtx: { tenantId: otherOrg } },
        )
      ).json(),
    ).toEqual({ claimed: true });
    expect(await claim('srv-faces', '51900000738')).toEqual({
      claimed: false,
      holder: { gateway: 'another organization', accountId: '' },
    });
  });

  it('a session caller (no server token) is refused', async () => {
    await expect(
      call({ action: 'claim', number, accountId: 'x' }, { tenantCtx: { tenantId: org } }),
    ).rejects.toMatchObject({ status: 401 });
  });

  it('a token whose org does not own the gateway row is refused', async () => {
    await expect(
      call(
        { action: 'claim', number, accountId: 'x' },
        { serverId: 'srv-faces', tenantCtx: { tenantId: '10000000-0000-4000-8000-000000000009' } },
      ),
    ).rejects.toMatchObject({ status: 401 });
  });

  it('rejects a body without a usable number', async () => {
    await expect(call({ action: 'claim', number: 'abc', accountId: 'x' })).rejects.toMatchObject({
      status: 400,
    });
    await expect(call({ action: 'steal', number, accountId: 'x' })).rejects.toMatchObject({
      status: 400,
    });
  });
});
