import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ limit: vi.fn(), upsert: vi.fn() }));
vi.mock('$server/auth/rate-limit', () => ({ checkRateLimit: mocks.limit }));
vi.mock('$server/services/inbox/inbox.service', () => ({ upsertNotification: mocks.upsert }));

const db = new PGlite();
const pg = drizzle(db);
vi.mock('$server/db/pg-client', () => ({
  getCoreDb: () => ({
    execute: async (statement: Parameters<typeof pg.execute>[0]) =>
      (await pg.execute(statement)).rows,
  }),
}));
import { POST } from './+server';

const org = '10000000-0000-4000-8000-000000000001';
const clinicOrg = '10000000-0000-4000-8000-000000000002';
const gw = '30000000-0000-4000-8000-000000000001';
const as = (serverId: string, tenantId = org) => ({ serverId, tenantCtx: { tenantId } });
const record = (over: Record<string, unknown> = {}) => ({
  accountId: '+51900000833',
  number: '…833',
  code: 401,
  at: '2026-11-16T10:00:00.000Z',
  closePayload: { message: 'Stream Errored (conflict)' },
  processUptimeSec: 125,
  image: 'sha256:0123',
  credsSavedAt: '2026-11-16T09:58:03.000Z',
  siblings: [],
  otherSiblings: 0,
  ...over,
});
async function call(body: unknown, locals: Record<string, unknown> = as('srv-faces')) {
  const request = new Request('http://localhost/api/gateway/whatsapp/logout-alert', {
    method: 'POST',
    body: JSON.stringify(body),
  });
  return (await POST({ locals, request } as never)) as Response;
}

beforeAll(async () => {
  await db.exec(`
    create table gateway (id uuid primary key, legacy_server_id text, org_id uuid, name text);
    create table channels (type text, gateway_id uuid, account_id text, tenant_id uuid);
    insert into gateway values ('${gw}', 'srv-faces', '${org}', 'faces');
  `);
});
afterAll(() => db.close());
beforeEach(async () => {
  vi.clearAllMocks();
  mocks.limit.mockReturnValue(true);
  mocks.upsert.mockResolvedValue('n-1');
  await db.exec('delete from channels');
});

describe('POST /api/gateway/whatsapp/logout-alert', () => {
  it('a 401 becomes one critical inbox row for channel admins, deduped per account, code and hour', async () => {
    const res = await call({
      record: record(),
      message: 'WhatsApp +51900000833 (…833): sesión cerrada',
    });
    expect(await res.json()).toEqual({ notificationId: 'n-1' });
    expect(mocks.upsert).toHaveBeenCalledTimes(1);
    const [ctx, draft] = mocks.upsert.mock.calls[0];
    expect(ctx.tenantId).toBe(org);
    expect(draft).toMatchObject({
      scope: 'role',
      orgId: org,
      capability: 'channels:manage',
      kind: 'channel.whatsapp_logged_out',
      severity: 'critical',
      title: 'WhatsApp …833 se desconectó (401) · volver a vincular',
      body: 'WhatsApp +51900000833 (…833): sesión cerrada',
      href: '/settings?s=comms',
      dedupeKey: `wa-logout:${gw}:+51900000833:401:2026-11-16T10`,
      data: { gateway: 'faces', record: record() },
    });
  });

  it("goes to the account's own org when the hub knows the channel", async () => {
    await db.exec(
      `insert into channels values ('whatsapp', '${gw}', '+51900000833', '${clinicOrg}')`,
    );
    await call({ record: record({ code: 440 }), message: '' });
    const [ctx, draft] = mocks.upsert.mock.calls[0];
    expect(ctx.tenantId).toBe(clinicOrg);
    expect(draft.orgId).toBe(clinicOrg);
    expect(draft.title).toContain('(440)');
    expect(draft.body).toBeNull();
  });

  it('a phone-keyed account without a masked number is masked in the title', async () => {
    await call({ record: record({ number: undefined }), message: '' });
    expect(mocks.upsert.mock.calls[0][1].title).toBe(
      'WhatsApp …833 se desconectó (401) · volver a vincular',
    );
  });

  it('a full number in the record never reaches the title', async () => {
    await call({ record: record({ number: '+51900000833', accountId: 'default' }), message: '' });
    expect(mocks.upsert.mock.calls[0][1].title).toBe(
      'WhatsApp default se desconectó (401) · volver a vincular',
    );
  });

  it('refuses a session caller, a foreign org token and a bad record', async () => {
    await expect(
      call({ record: record() }, { tenantCtx: { tenantId: org } }),
    ).rejects.toMatchObject({ status: 401 });
    await expect(call({ record: record() }, as('srv-faces', clinicOrg))).rejects.toMatchObject({
      status: 401,
    });
    await expect(call({ record: record({ code: 500 }) })).rejects.toMatchObject({ status: 400 });
    await expect(call({ record: record({ at: 'yesterday' }) })).rejects.toMatchObject({
      status: 400,
    });
    await expect(
      call({ record: record({ closePayload: 'x'.repeat(20_000) }) }),
    ).rejects.toMatchObject({ status: 400 });
    expect(mocks.upsert).not.toHaveBeenCalled();
  });
});
