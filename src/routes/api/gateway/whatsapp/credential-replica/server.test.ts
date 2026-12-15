import { createHash } from 'node:crypto';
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
import { POST as custodyRoute } from '../../custody/+server';

// Synthetic fixture: test org, test gateways and a reserved-looking test number.
const org = '10000000-0000-4000-8000-000000000204';
const otherOrg = '10000000-0000-4000-8000-000000000205';
const pool = '30000000-0000-4000-8000-000000000204';
const otherGw = '30000000-0000-4000-8000-000000000207';
const number = '51900000204';
// Same derivation as the gateway's credentialSlot().
const slotOf = (account: string) =>
  createHash('sha256').update(`minion-cred-slot:v1\0${org}\0${account}`).digest('hex');
const slot = slotOf(number);
const taskA = { node: 'node-a', task: 'task-a', container: 'ctr-a', nonce: 'boot-a' };
const taskB = { node: 'node-b', task: 'task-b', container: 'ctr-b', nonce: 'boot-b' };

const migration = (file: string) =>
  readFileSync(new URL(`../../../../../../supabase/migrations/${file}`, import.meta.url), 'utf8');

async function call(
  handler: typeof POST,
  path: string,
  body: Record<string, unknown>,
  serverId = 'srv-pool',
  tenantId = org,
) {
  const request = new Request(`http://localhost${path}`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
  const res = (await handler({
    locals: { serverId, tenantCtx: { tenantId } },
    request,
  } as never)) as Response;
  return res.json();
}
const custody = (body: Record<string, unknown>) =>
  call(custodyRoute, '/api/gateway/custody', {
    plugin: 'whatsapp',
    accountId: number,
    providerClaim: number,
    ...body,
  });
const replica = (body: Record<string, unknown>, serverId?: string, tenantId?: string) =>
  call(
    POST,
    '/api/gateway/whatsapp/credential-replica',
    { accountId: number, slot, ...body },
    serverId,
    tenantId,
  );

const b64 = (fill: number, size: number) => Buffer.alloc(size, fill).toString('base64');
const entry = (seq: number, fill = seq) => ({
  seq,
  kind: seq === 1 ? 'snapshot' : 'delta',
  keyVersion: 1,
  nonce: b64(fill, 12),
  ciphertext: b64(fill, 48),
});
const append = (holder: object, generation: number, entries: object[]) =>
  replica({ action: 'append', holder, generation, entries });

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
  await db.exec(migration('20261216130000_whatsapp_credential_replica.sql'));
  await db.exec(migration('20261216140000_account_custody_placement.sql'));
});
afterAll(() => {
  delete process.env.ACCOUNT_CUSTODY_ROUTES;
  return db.close();
});
beforeEach(async () => {
  vi.clearAllMocks();
  mocks.limit.mockReturnValue(true);
  await db.exec(`truncate account_custody, whatsapp_number_claims, whatsapp_credential_replica,
      whatsapp_credential_watermark, whatsapp_credential_keys;
    delete from gateway; delete from channels;
    insert into channels values ('whatsapp', '${pool}', '${number}', '${org}');
    insert into gateway values ('${pool}','srv-pool','${org}','pool','prd'),
                               ('${otherGw}','srv-other','${otherOrg}','other','prd');`);
  expect(await custody({ action: 'acquire', holder: taskA, expectedGeneration: 0 })).toMatchObject({
    outcome: 'acquired',
    generation: 1,
  });
});

describe('POST /api/gateway/whatsapp/credential-replica (spec 204 S3-T2)', () => {
  it('appends contiguously, is idempotent for the same bytes, and reports gaps and conflicts', async () => {
    expect(await append(taskA, 1, [entry(1), entry(2)])).toEqual({ outcome: 'ok', ackedSeq: 2 });
    // A resend after a lost reply: same bytes, same answer, no new rows.
    expect(await append(taskA, 1, [entry(2), entry(3)])).toEqual({ outcome: 'ok', ackedSeq: 3 });
    expect(await append(taskA, 1, [entry(5)])).toEqual({ outcome: 'gap', ackedSeq: 3 });
    // Out of order inside one batch is ordered by sequence.
    expect(await append(taskA, 1, [entry(5), entry(4)])).toEqual({ outcome: 'ok', ackedSeq: 5 });
    // Different bytes at an acknowledged position never overwrite it.
    expect(await append(taskA, 1, [entry(3, 99)])).toEqual({ outcome: 'conflict', ackedSeq: 5 });
    // Same bytes under another key version or kind is a conflict too (review 861-m4).
    expect(await append(taskA, 1, [{ ...entry(3), keyVersion: 2 }])).toEqual({
      outcome: 'conflict',
      ackedSeq: 5,
    });
    const rows = await db.query<{ n: number }>(
      'select count(*)::int as n from whatsapp_credential_replica',
    );
    expect(rows.rows[0].n).toBe(5);
  });

  it('fences a stale generation, another holder and a released row', async () => {
    expect(await append(taskB, 1, [entry(1)])).toMatchObject({ outcome: 'fenced' });
    expect(await append(taskA, 2, [entry(1)])).toMatchObject({ outcome: 'fenced' });
    // The holder of this account naming another account's slot is fenced too.
    expect(
      await replica({
        action: 'append',
        holder: taskA,
        generation: 1,
        slot: slotOf('other-account'),
        entries: [entry(1)],
      }),
    ).toMatchObject({ outcome: 'fenced' });
    expect(
      await replica({
        action: 'put-key',
        holder: taskA,
        generation: 1,
        slot: slotOf('other-account'),
        keyVersion: 1,
        wrappedKey: b64(1, 60),
      }),
    ).toEqual({ outcome: 'fenced' });
    expect(await append(taskA, 1, [entry(1)])).toMatchObject({ outcome: 'ok' });
    expect(
      await custody({
        action: 'release',
        holder: taskA,
        generation: 1,
        final: { credential: 1, operation: 0, ledger: 0 },
      }),
    ).toMatchObject({ outcome: 'released' });
    expect(await append(taskA, 1, [entry(2)])).toMatchObject({ outcome: 'fenced' });
    expect(
      await replica({
        action: 'put-key',
        holder: taskA,
        generation: 1,
        keyVersion: 2,
        wrappedKey: b64(1, 60),
      }),
    ).toEqual({ outcome: 'fenced' });
  });

  it('another org cannot read or write the slot, even with a valid gateway token', async () => {
    expect(await append(taskA, 1, [entry(1)])).toMatchObject({ outcome: 'ok' });
    expect(
      await replica(
        { action: 'append', holder: taskA, generation: 1, entries: [entry(2)] },
        'srv-other',
        otherOrg,
      ),
    ).toMatchObject({ outcome: 'fenced' });
    expect(
      await replica({ action: 'restore', holder: taskA, generation: 2 }, 'srv-other', otherOrg),
    ).toEqual({ outcome: 'fenced' });
    // A token for one org naming another org's tenant is refused before any query.
    await expect(
      replica({ action: 'restore', holder: taskA, generation: 2 }, 'srv-other', org),
    ).rejects.toMatchObject({ status: 401 });
  });

  it('stores wrapped keys insert-only and hands the successor the previous generation up to its final sequence', async () => {
    const wrapped = b64(7, 60);
    const putKey = (wrappedKey: string) =>
      replica({ action: 'put-key', holder: taskA, generation: 1, keyVersion: 1, wrappedKey });
    expect(await putKey(wrapped)).toEqual({ outcome: 'ok' });
    expect(await putKey(wrapped)).toEqual({ outcome: 'ok' });
    expect(await putKey(b64(8, 60))).toEqual({ outcome: 'conflict' });
    expect(await append(taskA, 1, [entry(1), entry(2), entry(3)])).toMatchObject({ ackedSeq: 3 });
    expect(
      await custody({
        action: 'release',
        holder: taskA,
        generation: 1,
        final: { credential: 3, operation: 0, ledger: 0 },
      }),
    ).toMatchObject({ outcome: 'released' });
    expect(
      await custody({ action: 'acquire', holder: taskB, expectedGeneration: 1 }),
    ).toMatchObject({ outcome: 'acquired', generation: 2 });
    // The old holder can no longer read; the new one gets ciphertext and wrapped keys only.
    expect(await replica({ action: 'restore', holder: taskA, generation: 2 })).toEqual({
      outcome: 'fenced',
    });
    const restored = await replica({ action: 'restore', holder: taskB, generation: 2 });
    expect(restored).toMatchObject({
      outcome: 'ok',
      sourceGeneration: 1,
      ackedSeq: 3,
      finalSeq: 3,
    });
    expect(restored.entries).toEqual([entry(1), entry(2), entry(3)]);
    expect(restored.keys).toEqual([{ keyVersion: 1, wrappedKey: wrapped }]);
  });

  it('restores only from the previous generation, never an older one (review 861-m1)', async () => {
    const release = (holder: object, generation: number) =>
      custody({
        action: 'release',
        holder,
        generation,
        final: { credential: 3, operation: 0, ledger: 0 },
      });
    expect(await append(taskA, 1, [entry(1), entry(2), entry(3)])).toMatchObject({ ackedSeq: 3 });
    expect(await release(taskA, 1)).toMatchObject({ outcome: 'released' });
    // Generation 2 uploads nothing and releases with the same final number.
    expect(
      await custody({ action: 'acquire', holder: taskB, expectedGeneration: 1 }),
    ).toMatchObject({ generation: 2 });
    expect(await release(taskB, 2)).toMatchObject({ outcome: 'released' });
    expect(
      await custody({ action: 'acquire', holder: taskA, expectedGeneration: 2 }),
    ).toMatchObject({ generation: 3 });
    expect(await replica({ action: 'restore', holder: taskA, generation: 3 })).toEqual({
      outcome: 'none',
    });
  });

  it('restore with no earlier generation answers none', async () => {
    expect(await replica({ action: 'restore', holder: taskA, generation: 1 })).toEqual({
      outcome: 'none',
    });
  });

  it('rejects bad bodies and session callers', async () => {
    await expect(
      replica({ action: 'append', holder: taskA, generation: 1, entries: [] }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      replica({
        action: 'append',
        holder: taskA,
        generation: 1,
        entries: [{ ...entry(1), nonce: 'not base64!' }],
      }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      replica({
        action: 'append',
        holder: taskA,
        generation: 1,
        slot: 'short',
        entries: [entry(1)],
      }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(replica({ action: 'drop', holder: taskA, generation: 1 })).rejects.toMatchObject({
      status: 400,
    });
    // Review 861-m2: base64 Postgres cannot decode, or of the wrong size, never reaches SQL,
    // and a constraint error becomes a 400 that logs nothing.
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const bad of [
      { nonce: 'A' },
      { nonce: 'AAAA' },
      { ciphertext: 'A' },
      { ciphertext: 'AAAA' },
    ]) {
      await expect(
        replica({
          action: 'append',
          holder: taskA,
          generation: 1,
          entries: [{ ...entry(1), ...bad }],
        }),
      ).rejects.toMatchObject({ status: 400 });
    }
    await expect(
      replica({ action: 'put-key', holder: taskA, generation: 1, keyVersion: 1, wrappedKey: 'A' }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      replica({
        action: 'append',
        holder: taskA,
        generation: 1,
        entries: [{ ...entry(1), kind: 'delta' }],
      }),
    ).rejects.toMatchObject({ status: 400 });
    expect(logged).not.toHaveBeenCalled();
    logged.mockRestore();
    const request = new Request('http://localhost/x', { method: 'POST', body: '{}' });
    await expect(POST({ locals: {}, request } as never)).rejects.toMatchObject({ status: 401 });
  });

  it('kill switch off: the route answers 404 (review X-m1)', async () => {
    process.env.ACCOUNT_CUSTODY_ROUTES = '';
    try {
      await expect(append(taskA, 1, [entry(1)])).rejects.toMatchObject({ status: 404 });
    } finally {
      process.env.ACCOUNT_CUSTODY_ROUTES = '1';
    }
  });

  it('keeps the tables away from anon and authenticated', async () => {
    const grants = await db.query<{ n: number }>(`
      select count(*)::int as n from information_schema.role_table_grants
       where table_name like 'whatsapp_credential_%' and grantee in ('anon','authenticated','PUBLIC')`);
    expect(grants.rows[0].n).toBe(0);
  });
});
