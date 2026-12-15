import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { IngestRow, RoutingPatch } from '$server/services/messages.service';
import { custodyLedgerFence } from './custody-ledger-fence';

const db = new PGlite();
const pg = drizzle(db);
const dialect = new PgDialect();
// The ledger transaction handle, over PGlite; records every statement it runs.
const statements: string[] = [];
const tx = {
  execute: async (statement: SQL) => {
    statements.push(dialect.sqlToQuery(statement).sql.replace(/\s+/g, ' ').trim());
    return (await pg.execute(statement)).rows;
  },
} as never;

// Synthetic fixture only.
const org = '10000000-0000-4000-8000-000000000204';
const otherOrg = '10000000-0000-4000-8000-000000000205';
const pool = '30000000-0000-4000-8000-000000000204';
const number = '51900000204';
const holder = { node: 'n', task: 't', container: 'c', nonce: 'b' };
const migration = (file: string) =>
  readFileSync(new URL(`../../../supabase/migrations/${file}`, import.meta.url), 'utf8');
const row = (clientId: string, extra: Partial<IngestRow> = {}) =>
  ({
    clientId,
    channel: 'whatsapp',
    accountId: number,
    direction: 'inbound',
    ...extra,
  }) as IngestRow;

beforeAll(async () => {
  await db.exec(`
    create role anon; create role authenticated;
    create table public.gateway (id uuid primary key, legacy_server_id text, org_id uuid, name text not null, channel text not null default 'prd');
    create table public.messages (client_id text primary key, org_id uuid, channel text, account_id text);
    insert into messages values ('m-managed', '${org}', 'whatsapp', '${number}'),
                                ('m-other', '${org}', 'whatsapp', 'not-managed');
  `);
  await db.exec(migration('20261204120000_whatsapp_number_claims.sql'));
  await db.exec(migration('20261209080000_whatsapp_dev_copies.sql'));
  await db.exec(migration('20261216120000_account_custody.sql'));
  await db.exec(`insert into gateway values ('${pool}','srv-pool','${org}','pool','prd')`);
});
afterAll(() => db.close());
beforeEach(async () => {
  statements.length = 0;
  await db.exec('truncate account_custody, whatsapp_number_claims');
  const acquire = (expected: number) =>
    db.query(
      `select * from account_custody_acquire($1,'whatsapp',$2,'prd',$2,$3,$4::jsonb,$5,30)`,
      [org, number, pool, JSON.stringify(holder), expected],
    );
  await acquire(0);
  await db.query(
    `select * from account_custody_release($1,'whatsapp',$2,'prd',$3::jsonb,1,'{}'::jsonb)`,
    [org, number, JSON.stringify(holder)],
  );
  await acquire(1); // now generation 2
});

async function fenceRows(rows: IngestRow[], orgId = org, serverId = 'srv-pool') {
  const fence = custodyLedgerFence(orgId, serverId, rows, []);
  const kept = fence.admitRows ? await fence.admitRows(tx, rows) : rows;
  return { rows: kept, refusedClientIds: fence.refusedRowIds() };
}
const patch = (clientId: string, custodyGeneration?: number): RoutingPatch => ({
  clientId,
  agentId: null,
  sessionKey: 's',
  custodyGeneration,
});

describe('custody ledger fence (spec 204 S3-T5)', () => {
  it('accepts the current generation and refuses a stale one or a missing stamp in a stamped batch', async () => {
    const result = await fenceRows([
      row('current', { custodyGeneration: 2 }),
      row('stale', { custodyGeneration: 1 }),
      row('unstamped'),
      row('other-account', { accountId: 'not-managed' }),
      row('webchat', { channel: 'webchat', accountId: null }),
    ]);
    expect(result.rows.map((r) => r.clientId)).toEqual(['current', 'other-account', 'webchat']);
    expect(result.refusedClientIds).toEqual(['stale', 'unstamped']);
  });

  it('reads the generations FOR SHARE inside the write transaction (review 863-m1)', async () => {
    await fenceRows([row('current', { custodyGeneration: 2 })]);
    expect(
      statements.some((q) => q.includes('from account_custody') && q.endsWith('for share')),
    ).toBe(true);
  });

  it('passes a request with no stamps unchanged without querying', async () => {
    const rows = [row('legacy-1'), row('legacy-2')];
    const fence = custodyLedgerFence(org, 'srv-pool', rows, [patch('m-managed')]);
    expect(fence.admitRows).toBeUndefined();
    expect(fence.admitPatches).toBeUndefined();
    expect(statements).toEqual([]);
  });

  it('refuses every stamp when the gateway row does not resolve, and a stamp with no custody row (review 863-m1)', async () => {
    expect(
      (await fenceRows([row('x', { custodyGeneration: 2 })], org, 'srv-unknown')).refusedClientIds,
    ).toEqual(['x']);
    expect(
      (await fenceRows([row('y', { accountId: 'not-managed', custodyGeneration: 1 })]))
        .refusedClientIds,
    ).toEqual(['y']);
  });

  it("never applies another org's custody or gateway", async () => {
    const result = await fenceRows([row('x', { custodyGeneration: 1 }), row('z')], otherOrg);
    expect(result.refusedClientIds).toEqual(['x']);
    expect(result.rows.map((r) => r.clientId)).toEqual(['z']);
  });

  it("fences routing patches by the stored row's account (review 863-m2)", async () => {
    const patches = [
      patch('m-managed', 2),
      patch('m-managed', 1),
      patch('m-other'),
      patch('m-missing'),
    ];
    const fence = custodyLedgerFence(org, 'srv-pool', [], patches);
    const kept = await fence.admitPatches!(tx, patches);
    expect(kept.map((p) => p.custodyGeneration ?? p.clientId)).toEqual([2, 'm-other', 'm-missing']);
    expect(fence.refusedPatchIds()).toEqual(['m-managed']);
    // An unstamped patch on a managed account in a stamped request is refused too.
    const mixed = custodyLedgerFence(
      org,
      'srv-pool',
      [row('r', { custodyGeneration: 2 })],
      [patch('m-managed')],
    );
    expect(await mixed.admitPatches!(tx, [patch('m-managed')])).toEqual([]);
  });
});
