import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  limit: vi.fn(),
  upsert: vi.fn(),
  resolveDevGateway: vi.fn(),
  serverCtx: vi.fn(),
  requireCapability: vi.fn(),
  // Spec 208: `${org}:${gateway id or build channel}` where WhatsApp is off.
  off: new Set<string>(),
  switchDown: false,
  // Work the route hands to Vercel's request lifecycle (`waitUntil`) after it answers.
  detached: [] as Promise<unknown>[],
  // Runs once right after the dev-copy claim statement, to move the holder mid-request.
  afterDecision: undefined as undefined | (() => Promise<unknown>),
}));
vi.mock('@vercel/functions', () => ({
  waitUntil: (work: Promise<unknown>) => mocks.detached.push(work),
}));
vi.mock('$server/auth/rate-limit', () => ({ checkRateLimit: mocks.limit }));
vi.mock('$server/auth/effective-authority', () => ({ rejectSimulatedDelegation: vi.fn() }));
vi.mock('$server/auth/core-ctx', () => ({ getServerCtx: mocks.serverCtx }));
vi.mock('$server/services/rbac.service', () => ({ requireOrgCapability: mocks.requireCapability }));
vi.mock('$lib/server/gateway-rpc', () => ({ resolveOrgGatewayRpc: mocks.resolveDevGateway }));
// upsertNotification inserts with on conflict (dedupe_key) do nothing (inbox.service), so
// the same dedupeKey on a repeat refusal means no second row.
vi.mock('$server/services/plugin-org.service', async (actual) => ({
  ...(await actual<typeof import('$server/services/plugin-org.service')>()),
  assertChannelOn: async () => {},
  isPluginDisabledForOrg: async (ctx: { tenantId: string }, gateway: string, plugin: string) => {
    if (mocks.switchDown) throw new Error('switch unreadable');
    return plugin === 'whatsapp' && mocks.off.has(`${ctx.tenantId}:${gateway}`);
  },
  resolveOrgPluginState: async (
    ctx: { tenantId: string },
    { buildChannel }: { buildChannel: string },
  ) => {
    if (mocks.switchDown) throw new Error('switch unreadable');
    return {
      target: null,
      off: mocks.off.has(`${ctx.tenantId}:${buildChannel}`) ? ['whatsapp'] : [],
    };
  },
}));
vi.mock('$server/services/inbox/inbox.service', () => ({ upsertNotification: mocks.upsert }));

const db = new PGlite();
const pg = drizzle(db);
const dialect = new PgDialect();
// PGlite returns { rows }; production postgres-js returns the row array.
vi.mock('$server/db/pg-client', () => ({
  getCoreDb: () => ({
    execute: async (statement: Parameters<typeof pg.execute>[0]) => {
      const rows = (await pg.execute(statement)).rows;
      const hook = mocks.afterDecision;
      if (
        hook &&
        typeof statement !== 'string' &&
        dialect.sqlToQuery(statement.getSQL()).sql.includes('insert into whatsapp_dev_copy_claims')
      ) {
        mocks.afterDecision = undefined;
        await hook();
      }
      return rows;
    },
  }),
}));
import { getCoreDb } from '$server/db/pg-client';
import {
  GET as manualDevCopyList,
  POST as manualDevCopy,
} from '../../../servers/[id]/channels/whatsapp-dev-copies/+server';
import { POST } from './+server';

const org = '10000000-0000-4000-8000-000000000001';
const faces = '30000000-0000-4000-8000-000000000001';
const fallback = '30000000-0000-4000-8000-000000000002';
const number = '+51 900 000 738';
// A Dev gateway of another organisation, beside dev1/dev2 of the number's own org.
const devOrg = '10000000-0000-4000-8000-000000000008';
const dev1 = '30000000-0000-4000-8000-000000000008';
const dev2 = '30000000-0000-4000-8000-000000000009';
const devOther = '30000000-0000-4000-8000-000000000010';
const copy1 = 'dev-copy-80000000-0000-4000-8000-000000000001';
const copy2 = 'dev-copy-80000000-0000-4000-8000-000000000002';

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
    create table public.gateway (id uuid primary key, legacy_server_id text, org_id uuid, name text not null, channel text not null default 'prd');
    create table public.channels (type text, gateway_id uuid, account_id text, tenant_id uuid);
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
  await db.exec(
    readFileSync(
      new URL(
        '../../../../../../supabase/migrations/20261209080000_whatsapp_dev_copies.sql',
        import.meta.url,
      ),
      'utf8',
    ),
  );
  await db.exec(
    readFileSync(
      new URL(
        '../../../../../../supabase/migrations/20261216120000_account_custody.sql',
        import.meta.url,
      ),
      'utf8',
    ),
  );
});
afterAll(() => db.close());
beforeEach(async () => {
  vi.clearAllMocks();
  // Reset, not only clear: one test's failing writer must not reach the next test.
  mocks.upsert.mockReset();
  mocks.detached.length = 0;
  mocks.afterDecision = undefined;
  mocks.off.clear();
  mocks.switchDown = false;
  mocks.limit.mockReturnValue(true);
  await db.exec(`truncate whatsapp_dev_copy_sends, whatsapp_dev_copy_claims, whatsapp_number_claims, account_custody; delete from gateway; delete from channels;
    insert into gateway values ('${faces}','srv-faces','${org}','faces'),
                               ('${fallback}','srv-default','${org}','default');
    insert into gateway values ('${dev1}','srv-dev-one','${org}','dev-one','dev'),
                               ('${dev2}','srv-dev-two','${org}','dev-two','dev'),
                               ('${devOther}','srv-dev-other','${devOrg}','dev-other','dev');`);
});

describe('POST /api/gateway/whatsapp/claim', () => {
  it('allows one same-org Dev copy without moving primary, disclosing the holder or emitting critical notices', async () => {
    await claim('srv-faces', 'primary-slot');
    const run = (serverId: string, accountId: string, action = 'claim-dev-copy') =>
      call({ action, number, accountId }, { serverId, tenantCtx: { tenantId: org } }).then((res) =>
        res.json(),
      );
    const [a, b] = await Promise.all([run('srv-dev-one', copy1), run('srv-dev-two', copy2)]);
    const [winner, winnerSlot] = a.claimed ? ['srv-dev-one', copy1] : ['srv-dev-two', copy2];
    expect([a, b].filter((result) => result.claimed)).toEqual([
      { claimed: true, mode: 'dev-copy' },
    ]);
    expect((await run(winner, winnerSlot)).claimed).toBe(true);
    expect(await run(winner, winnerSlot, 'check-dev-copy')).toEqual({
      claimed: true,
      mode: 'dev-copy',
    });
    expect(mocks.upsert).toHaveBeenCalledTimes(1);
    expect(mocks.upsert.mock.calls[0]?.[1]).toMatchObject({ severity: 'info', orgId: org });
    expect(await claim('srv-default', 'second-production')).toMatchObject({ claimed: false });
    expect(await run(winner, winnerSlot, 'release-dev-copy')).toEqual({ released: true });
    expect(
      (await db.query('select gateway_id, account_id from whatsapp_number_claims')).rows,
    ).toEqual([{ gateway_id: faces, account_id: 'primary-slot' }]);
  });

  it('allows only a signed-in Dev manager to mint a one-time permit for one exact manual DM', async () => {
    await claim('srv-faces', 'primary-slot');
    const devLocals = { serverId: 'srv-dev-one', tenantCtx: { tenantId: org } };
    const result = await call({ action: 'claim-dev-copy', number, accountId: copy1 }, devLocals);
    expect(await result.json()).toEqual({ claimed: true, mode: 'dev-copy' });
    const text = { accountId: copy1, to: '12025550124', text: 'synthetic' };
    const gatewayCall = vi.fn().mockResolvedValue({ ok: true });
    mocks.resolveDevGateway.mockResolvedValue({ gatewayId: dev1, call: gatewayCall });
    mocks.serverCtx.mockResolvedValue({
      db: getCoreDb(),
      gatewayId: dev1,
      profileId: 'fictional-profile',
      tenantId: org,
    });
    const run = (locals: object, body: object = text) =>
      manualDevCopy({
        locals,
        params: { id: dev1 },
        request: new Request('http://localhost/dev-copy', {
          method: 'POST',
          body: JSON.stringify({ action: 'send', ...body }),
        }),
      } as never);
    const human = {
      authSessionId: 'synthetic-session',
      user: { supabaseId: 'fixture' },
      buildChannel: 'dev',
    };
    await expect(run({ ...human, ...devLocals })).rejects.toMatchObject({ status: 401 });
    await expect(run({ ...human, buildChannel: 'prd' })).rejects.toMatchObject({ status: 403 });
    await expect(run(human, { ...text, to: '51900000738' })).rejects.toMatchObject({ status: 404 });
    expect(gatewayCall).not.toHaveBeenCalled();

    expect(await (await run(human)).json()).toEqual({ ok: true });
    expect(mocks.requireCapability).toHaveBeenCalledWith(human, 'channels', 'manage');
    expect(gatewayCall).toHaveBeenCalledTimes(1);
    expect(gatewayCall).toHaveBeenCalledWith('whatsapp.devCopy.send', {
      ...text,
      permitId: expect.any(String),
    });
    const payload = gatewayCall.mock.calls[0][1];
    const consume = (overrides: object = {}, locals = devLocals) =>
      call({ ...payload, ...overrides, action: 'consume-dev-copy-send' }, locals).then((r) =>
        r.json(),
      );
    expect(await consume({ text: 'other text' })).toEqual({ authorized: false });
    expect(await consume({}, { ...devLocals, serverId: 'srv-dev-two' })).toEqual({
      authorized: false,
    });
    expect(await consume()).toEqual({ authorized: true });
    expect(await consume()).toEqual({ authorized: false });
  });

  describe('a Dev copy needs the production holder in its own organisation', () => {
    const dev = (serverId: string, tenantId: string, body: object) =>
      call(body, { serverId, tenantCtx: { tenantId } }).then((res) => res.json());
    const critical = () =>
      mocks.upsert.mock.calls
        .filter(([, draft]) => draft.severity === 'critical')
        .map(([ctx, draft]) => ({ org: ctx.tenantId, key: draft.dedupeKey }));
    const refusedKeys = [
      { org: devOrg, key: `wa-claim-refused:51900000738:${devOther}:${devOrg}` },
      { org, key: `wa-claim-refused:51900000738:${devOther}:${org}` },
    ];
    const copy3 = 'dev-copy-80000000-0000-4000-8000-000000000003';
    const foreign = { action: 'claim-dev-copy', number, accountId: copy3 };
    const settle = () => Promise.all(mocks.detached);

    it("refuses another organisation's Dev gateway, grants the same org's, and a retry stays idempotent", async () => {
      await claim('srv-faces', 'primary-slot');
      expect(await dev('srv-dev-other', devOrg, foreign)).toEqual({ claimed: false });
      expect(await dev('srv-dev-other', devOrg, foreign)).toEqual({ claimed: false });
      expect((await db.query('select 1 from whatsapp_dev_copy_claims')).rows).toEqual([]);
      await settle();
      // Both refusals carry the same dedupe keys, so the inbox keeps one alert per side.
      expect(critical()).toEqual([...refusedKeys, ...refusedKeys]);

      const own = { action: 'claim-dev-copy', number, accountId: copy1 };
      expect(await dev('srv-dev-one', org, own)).toEqual({ claimed: true, mode: 'dev-copy' });
      expect(await dev('srv-dev-one', org, own)).toEqual({ claimed: true, mode: 'dev-copy' });
      expect(await dev('srv-dev-other', devOrg, foreign)).toEqual({ claimed: false });
      await settle();
      expect(critical()).toEqual([...refusedKeys, ...refusedKeys, ...refusedKeys]);
      expect(
        (await db.query('select gateway_id, account_id from whatsapp_dev_copy_claims')).rows,
      ).toEqual([{ gateway_id: dev1, account_id: copy1 }]);
    });

    it('alerts both organisations through the ordinary refused-claim alert, showing only the last digits', async () => {
      await claim('srv-faces', 'primary-slot');
      expect(await dev('srv-dev-other', devOrg, foreign)).toEqual({ claimed: false });
      await settle();
      expect(critical()).toEqual(refusedKeys);
      const drafts = mocks.upsert.mock.calls.map(([, draft]) => draft);
      for (const draft of drafts)
        expect(draft).toMatchObject({
          scope: 'role',
          capability: 'channels:manage',
          kind: 'channel.whatsapp_claim_refused',
          href: '/settings?s=comms',
          subjectId: '…738',
        });
      const shown = JSON.stringify(drafts.map((d) => [d.title, d.subjectId, d.data]));
      expect(shown).not.toContain('900000738');
      // The holder's gateway and account are never named, to either side or in the answer.
      expect(shown).not.toContain('faces');
      expect(shown).not.toContain('primary-slot');
    });

    it.each([
      ['asking', [`${devOrg}:${devOther}`], [refusedKeys[1]]],
      ['holding', [`${org}:prd`], [refusedKeys[0]]],
      ['asking and the holding', [`${devOrg}:${devOther}`, `${org}:prd`], []],
      // Another gateway's switch is not this one's.
      ['asking (on production only)', [`${devOrg}:prd`], refusedKeys],
    ])(
      'stays refused and tells nobody in the %s organisation with WhatsApp off',
      async (_, off, told) => {
        await claim('srv-faces', 'primary-slot');
        off.forEach((key) => mocks.off.add(key));
        expect(await dev('srv-dev-other', devOrg, foreign)).toEqual({ claimed: false });
        await settle();
        expect(critical()).toEqual(told);
        expect((await db.query('select 1 from whatsapp_dev_copy_claims')).rows).toEqual([]);

        // Nothing was stored, so the next refusal after turning it on alerts again.
        mocks.off.clear();
        mocks.upsert.mockClear();
        await dev('srv-dev-other', devOrg, foreign);
        await settle();
        expect(critical()).toEqual(refusedKeys);
      },
    );

    it('keeps both alerts when the switch cannot be read', async () => {
      await claim('srv-faces', 'primary-slot');
      mocks.switchDown = true;
      expect(await dev('srv-dev-other', devOrg, foreign)).toEqual({ claimed: false });
      await settle();
      expect(critical()).toEqual(refusedKeys);
    });

    it('answers the refusal while the alert writes are still held', async () => {
      await claim('srv-faces', 'primary-slot');
      mocks.upsert.mockReturnValue(new Promise(() => {}));
      const timeout = new Promise((resolve) => setTimeout(resolve, 2_000, 'timed out'));
      const answer = await Promise.race([dev('srv-dev-other', devOrg, foreign), timeout]);
      expect(answer).toEqual({ claimed: false });
      // The held write is the asking side's; the holder side's waits behind it.
      expect(mocks.detached).toHaveLength(1);
      expect(mocks.upsert).toHaveBeenCalledTimes(1);
      expect((await db.query('select 1 from whatsapp_dev_copy_claims')).rows).toEqual([]);
    });

    it('a refusal whose alert writes both fail still answers, logging static context only', async () => {
      await claim('srv-faces', 'primary-slot');
      mocks.upsert
        .mockRejectedValueOnce(new Error('down'))
        .mockRejectedValueOnce(new Error('down'));
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      expect(await dev('srv-dev-other', devOrg, foreign)).toEqual({ claimed: false });
      await settle();
      expect(log.mock.calls).toEqual([
        ['[whatsapp/claim] refused-claim alert failed', { side: 'asking', error: 'Error' }],
        ['[whatsapp/claim] refused-claim alert failed', { side: 'holder', error: 'Error' }],
      ]);
      log.mockRestore();
      expect((await db.query('select 1 from whatsapp_dev_copy_claims')).rows).toEqual([]);
    });

    it.each([
      ['asking', 0],
      ['holder', 1],
    ] as const)(
      "a failed %s-side write leaves the other side's alert and keeps bound values out of logs",
      async (side, failing) => {
        await claim('srv-faces', 'primary-slot');
        // A driver error that echoes every bound parameter of the insert.
        const leaky = new Error(
          `duplicate key wa-claim-refused:51900000738:${devOther}:${org} ${devOrg} faces primary-slot ${copy3}`,
        );
        mocks.upsert.mockImplementation(async () => {
          if (mocks.upsert.mock.calls.length === failing + 1) throw leaky;
        });
        const log = vi.spyOn(console, 'error').mockImplementation(() => {});
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        expect(await dev('srv-dev-other', devOrg, foreign)).toEqual({ claimed: false });
        await settle();
        expect(critical()).toEqual(refusedKeys);
        expect(log.mock.calls).toEqual([
          ['[whatsapp/claim] refused-claim alert failed', { side, error: 'Error' }],
        ]);
        const logged = JSON.stringify([log.mock.calls, warn.mock.calls]);
        for (const secret of ['900000738', devOther, devOrg, org, 'faces', 'primary-slot', copy3])
          expect(logged).not.toContain(secret);
        log.mockRestore();
        warn.mockRestore();
      },
    );

    describe('a holder change after the refusal cannot redirect or invent the alert', () => {
      const thirdOrg = '10000000-0000-4000-8000-000000000009';
      const thirdPrd = '30000000-0000-4000-8000-000000000012';
      const moveTo = (gateway: string | null) => async () => {
        await db.query('delete from whatsapp_number_claims');
        if (gateway)
          await db.query(
            `insert into whatsapp_number_claims (number, gateway_id, account_id) values ('51900000738', $1, 'third-wa')`,
            [gateway],
          );
      };
      beforeEach(() =>
        db.exec(
          `insert into gateway values ('${thirdPrd}','srv-third-prd','${thirdOrg}','third');`,
        ),
      );

      it('the holder that refused is alerted even after the number moves to a third organisation', async () => {
        await claim('srv-faces', 'primary-slot');
        mocks.afterDecision = moveTo(thirdPrd);
        expect(await dev('srv-dev-other', devOrg, foreign)).toEqual({ claimed: false });
        await settle();
        expect(critical()).toEqual(refusedKeys);
      });

      it('the holder that refused is alerted even after it releases the number', async () => {
        await claim('srv-faces', 'primary-slot');
        mocks.afterDecision = moveTo(null);
        expect(await dev('srv-dev-other', devOrg, foreign)).toEqual({ claimed: false });
        await settle();
        expect(critical()).toEqual(refusedKeys);
      });

      it('a refusal that was not cross-organisation stays silent when a foreign holder arrives', async () => {
        mocks.afterDecision = moveTo(thirdPrd);
        expect(await dev('srv-dev-one', org, { ...foreign, accountId: copy1 })).toEqual({
          claimed: false,
        });
        await settle();
        expect(critical()).toEqual([]);
      });
    });

    it('raises no critical alert for a same-organisation grant or for refusals that are not cross-organisation', async () => {
      const unheld = { action: 'claim-dev-copy', number, accountId: copy1 };
      expect(await dev('srv-dev-one', org, unheld)).toEqual({ claimed: false });
      await claim('srv-faces', 'primary-slot');
      expect(await dev('srv-dev-one', org, unheld)).toEqual({ claimed: true, mode: 'dev-copy' });
      const second = { action: 'claim-dev-copy', number, accountId: copy2 };
      expect(await dev('srv-dev-two', org, second)).toEqual({ claimed: false });
      // A start-time check is not the claim path and stays silent.
      const check = { action: 'check-dev-copy', number, accountId: copy2 };
      expect(await dev('srv-dev-other', devOrg, check)).toEqual({ claimed: false });
      await settle();
      expect(critical()).toEqual([]);
      expect(mocks.upsert).toHaveBeenCalledTimes(1);
    });

    it('an admitted copy stops working once another organisation holds the number, but can still be removed', async () => {
      const otherPrd = '30000000-0000-4000-8000-000000000011';
      await db.exec(
        `insert into gateway values ('${otherPrd}','srv-other-prd','${devOrg}','acme');`,
      );
      await claim('srv-faces', 'primary-slot');
      const own = { number, accountId: copy1 };
      await dev('srv-dev-one', org, { ...own, action: 'claim-dev-copy' });
      const text = { accountId: copy1, to: '12025550124', text: 'synthetic' };
      const gatewayCall = vi.fn().mockResolvedValue({ ok: true });
      mocks.resolveDevGateway.mockResolvedValue({ gatewayId: dev1, call: gatewayCall });
      mocks.serverCtx.mockResolvedValue({
        db: getCoreDb(),
        gatewayId: dev1,
        profileId: 'fictional-profile',
        tenantId: org,
      });
      const human = {
        authSessionId: 'synthetic-session',
        user: { supabaseId: 'fixture' },
        buildChannel: 'dev',
      };
      const send = () =>
        manualDevCopy({
          locals: human,
          params: { id: dev1 },
          request: new Request('http://localhost/dev-copy', {
            method: 'POST',
            body: JSON.stringify({ action: 'send', ...text }),
          }),
        } as never);
      const list = () => manualDevCopyList({ locals: human, params: { id: dev1 } } as never);
      await send();
      const permit = gatewayCall.mock.calls[0][1];

      // The production claim moves to another organisation after admission.
      await call({ action: 'release', number, accountId: 'primary-slot' });
      expect(
        await dev('srv-other-prd', devOrg, { action: 'claim', number, accountId: 'acme-wa' }),
      ).toEqual({ claimed: true });

      // Soft, so each of the three uses reports on its own.
      expect.soft(await dev('srv-dev-one', org, { ...own, action: 'check-dev-copy' })).toEqual({
        claimed: false,
      });
      expect
        .soft(await dev('srv-dev-one', org, { ...permit, action: 'consume-dev-copy-send' }))
        .toEqual({ authorized: false });
      await expect.soft(send()).rejects.toMatchObject({ status: 404 });
      expect(gatewayCall).toHaveBeenCalledTimes(1);
      // Still listed and releasable, so the operator can remove the linked device.
      expect(await (await list()).json()).toEqual({
        copies: [{ accountId: copy1, lastDigits: '738' }],
      });

      // With no holder left, a confirmed copy stays isolated (spec 199 FR-002).
      await dev('srv-other-prd', devOrg, { action: 'release', number, accountId: 'acme-wa' });
      expect(await dev('srv-dev-one', org, { ...own, action: 'check-dev-copy' })).toEqual({
        claimed: true,
        mode: 'dev-copy',
      });
      expect(await dev('srv-dev-one', org, { ...own, action: 'release-dev-copy' })).toEqual({
        released: true,
      });
    });
  });

  it('refuses an ordinary or production gateway asking for a Dev-only allowance', async () => {
    await claim('srv-faces', 'primary-slot');
    await expect(
      call({ action: 'claim-dev-copy', number, accountId: copy1 }, as('srv-default')),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      call(
        { action: 'claim', number, accountId: copy1 },
        {
          serverId: 'srv-dev-one',
          tenantCtx: { tenantId: org },
        },
      ),
    ).rejects.toMatchObject({ status: 400 });
    expect((await db.query('select number from whatsapp_dev_copy_claims')).rows).toEqual([]);
  });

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

  describe("only the number's own organization may claim it", () => {
    const otherOrg = '10000000-0000-4000-8000-000000000002';
    const acmeGw = '30000000-0000-4000-8000-000000000003';
    const channel = (tenant: string, gateway: string, accountId = '+51900000738') =>
      db.exec(`insert into channels values ('whatsapp','${gateway}','${accountId}','${tenant}')`);
    const alerted = () =>
      mocks.upsert.mock.calls.map(([ctx, draft]) => ({ org: ctx.tenantId, key: draft.dedupeKey }));

    it('a number whose channel row is in the same org is allowed (any gateway of that org)', async () => {
      await channel(org, acmeGw);
      expect(await claim('srv-default', '+51900000738')).toEqual({ claimed: true });
      expect(mocks.upsert).not.toHaveBeenCalled();
    });

    it('a number the hub has never seen is allowed (first pairing)', async () => {
      await channel(otherOrg, acmeGw, '+51900000999');
      expect(await claim('srv-faces', '+51900000738')).toEqual({ claimed: true });
    });

    it("another org's number is refused, nothing is claimed, and both orgs get one alert", async () => {
      await channel(otherOrg, acmeGw);
      expect(await claim('srv-faces', '+51900000738')).toEqual({
        claimed: false,
        holder: { gateway: 'another organization', accountId: '' },
      });
      expect((await db.query('select 1 from whatsapp_number_claims')).rows).toEqual([]);
      expect(alerted()).toEqual([
        { org, key: `wa-claim-refused:51900000738:${faces}:${org}` },
        { org: otherOrg, key: `wa-claim-refused:51900000738:${faces}:${otherOrg}` },
      ]);
      const draft = mocks.upsert.mock.calls[0][1];
      expect(draft).toMatchObject({
        capability: 'channels:manage',
        href: '/settings?s=comms',
        kind: 'channel.whatsapp_claim_refused',
      });
      // What people read (title, subject, data) shows only the last three digits.
      const shown = mocks.upsert.mock.calls.map(([, d]) => [d.title, d.subjectId, d.data]);
      expect(JSON.stringify(shown)).not.toContain('900000738');
      expect(JSON.stringify(shown)).toContain('…738');
    });

    it('an ordinary refusal skips the organisation with WhatsApp off and still refuses', async () => {
      await channel(otherOrg, acmeGw);
      mocks.off.add(`${otherOrg}:prd`);
      expect((await claim('srv-faces', '+51900000738')).claimed).toBe(false);
      expect(alerted().map((a) => a.org)).toEqual([org]);
    });

    it('a repeat refusal reuses the same dedupe keys (no new alerts)', async () => {
      await channel(otherOrg, acmeGw);
      await claim('srv-faces', '+51900000738');
      const first = alerted();
      mocks.upsert.mockClear();
      await claim('srv-faces', '+51900000738');
      expect(alerted()).toEqual(first);
    });

    it('a gateway whose own synced config carries the number for another org is allowed', async () => {
      // e.g. a MINION gateway hosting a FACES account through channels.accountOrgs.
      await channel(otherOrg, faces);
      expect(await claim('srv-faces', '+51900000738')).toEqual({ claimed: true });
      expect(mocks.upsert).not.toHaveBeenCalled();
    });

    it("a claim another org's gateway already holds alerts both orgs", async () => {
      await db.exec(`insert into gateway values ('${acmeGw}','srv-other','${otherOrg}','acme');`);
      await call(
        { action: 'claim', number, accountId: 'acme-wa' },
        { serverId: 'srv-other', tenantCtx: { tenantId: otherOrg } },
      );
      expect((await claim('srv-faces', '+51900000738')).claimed).toBe(false);
      expect(alerted().map((a) => a.org)).toEqual([org, otherOrg]);
    });

    it('a failing alert still returns the refusal (an error would make the gateway start)', async () => {
      await channel(otherOrg, acmeGw);
      mocks.upsert
        .mockRejectedValueOnce(new Error('db down'))
        .mockRejectedValueOnce(new Error('db down'));
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      expect((await claim('srv-faces', '+51900000738')).claimed).toBe(false);
      expect(log).toHaveBeenCalledTimes(2);
      log.mockRestore();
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
