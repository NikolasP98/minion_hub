import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IngestRow } from '$server/services/messages.service';

const db = new PGlite();
const pg = drizzle(db);
vi.mock('$server/db/pg-client', () => ({
  getCoreDb: () => ({
    execute: async (statement: Parameters<typeof pg.execute>[0]) =>
      (await pg.execute(statement)).rows,
  }),
}));
import { fenceCustodyGeneration } from './custody-ledger-fence';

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
  `);
  await db.exec(migration('20261204120000_whatsapp_number_claims.sql'));
  await db.exec(migration('20261209080000_whatsapp_dev_copies.sql'));
  await db.exec(migration('20261216120000_account_custody.sql'));
  await db.exec(`insert into gateway values ('${pool}','srv-pool','${org}','pool','prd')`);
});
afterAll(() => db.close());
beforeEach(async () => {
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

describe('custody ledger fence (spec 204 S3-T5)', () => {
  it('accepts the current generation and refuses a stale one or a missing stamp in a stamped batch', async () => {
    const result = await fenceCustodyGeneration(org, 'srv-pool', [
      row('current', { custodyGeneration: 2 }),
      row('stale', { custodyGeneration: 1 }),
      row('unstamped'),
      row('other-account', { accountId: 'not-managed', custodyGeneration: 1 }),
      row('webchat', { channel: 'webchat', accountId: null }),
    ]);
    expect(result.rows.map((r) => r.clientId)).toEqual(['current', 'other-account', 'webchat']);
    expect(result.refusedClientIds).toEqual(['stale', 'unstamped']);
  });

  it('passes a batch with no stamps unchanged without querying', async () => {
    const rows = [row('legacy-1'), row('legacy-2')];
    expect(await fenceCustodyGeneration(org, 'srv-pool', rows)).toEqual({
      rows,
      refusedClientIds: [],
    });
  });

  it("never applies another org's custody", async () => {
    const result = await fenceCustodyGeneration(otherOrg, 'srv-pool', [
      row('x', { custodyGeneration: 1 }),
    ]);
    expect(result.refusedClientIds).toEqual([]);
  });
});
