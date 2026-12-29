import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { Sql } from 'postgres';
import { matrixUuid } from './seed/ids';
import { ORG_BUSINESS } from './seed/tenancy';

/** Make the deliberately stuck QA job idle while checking page readiness. */
export async function idlePluginProofFinance(sql: Sql) {
  const jobId = matrixUuid('fin.sync.stuck-running');
  const [row] = await sql<{ snapshot: Record<string, unknown> }[]>`
    select to_jsonb(j) as snapshot from fin_sync_jobs j
    where id = ${jobId} and org_id = ${ORG_BUSINESS} and provider = 'susii'
  `;
  assert(row, 'Known synthetic finance job');
  const before = row.snapshot;
  assert.equal(before.total, 500);
  assert.equal(before.processed, 120);
  assert.equal(before.status, 'running');
  const triggers = await sql`
    select tgname from pg_trigger
    where tgrelid = 'fin_sync_jobs'::regclass and not tgisinternal
  `;
  assert.equal(triggers.length, 0, 'Fixture status has no unmodelled mutation trigger');
  const digest = (value: unknown) =>
    createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const receipt: {
    orgId: string;
    jobId: string;
    beforeHash: string;
    fixtureStatus: string;
    restored: boolean;
    afterHash?: string;
  } = {
    orgId: ORG_BUSINESS,
    jobId,
    beforeHash: digest(before),
    fixtureStatus: 'cancelled',
    restored: false,
  };
  const changed = await sql`
    update fin_sync_jobs set status = 'cancelled'
    where id = ${jobId} and org_id = ${ORG_BUSINESS} and status = 'running'
    returning id
  `;
  assert.equal(changed.length, 1, 'Owned idle finance fixture');
  return {
    receipt,
    async restore() {
      const restored = await sql`
        update fin_sync_jobs set status = 'running'
        where id = ${jobId} and org_id = ${ORG_BUSINESS} and status = 'cancelled'
        returning id
      `;
      assert.equal(restored.length, 1, 'Owned finance fixture restoration');
      const [after] = await sql<{ snapshot: Record<string, unknown> }[]>`
        select to_jsonb(j) as snapshot from fin_sync_jobs j
        where id = ${jobId} and org_id = ${ORG_BUSINESS}
      `;
      assert.deepEqual(after.snapshot, before, 'Complete original finance row restored');
      receipt.afterHash = digest(after.snapshot);
      receipt.restored = true;
    },
  };
}
