import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  DISPOSABLE_DATABASE_MARKER,
  openDisposablePostgres,
} from '../../../scripts/qc/disposable-postgres';
import {
  openOperatorNativeChild,
  type OperatorNativeChild,
} from '$server/test-utils/operator-native-child';

/**
 * Spec 204 S2-T5 (Hub side) on a disposable loopback PostgreSQL: a restored baseline child with
 * synthetic non-FACES orgs only. Two replicas of one logical binding are two workload bearers.
 * The "cold volume" is a new database copied from the held one (CREATE DATABASE … TEMPLATE)
 * after every session to it ended; the replicas then reconnect with new pools (cold cache).
 * No provider, poller, scheduler or Gateway process runs here.
 */
const MIGRATIONS = [
  '../../../supabase/migrations/20261215120000_spec204_logical_binding.sql',
  '../../../supabase/migrations/20261219120000_spec204_pairing_observations.sql',
].map((path) => new URL(path, import.meta.url));
let service: postgres.Sql;
const GATEWAY = randomUUID();
vi.mock('$server/db/pg-pool', async (load) => ({
  ...(await load<typeof import('$server/db/pg-pool')>()),
  getPgClient: () => service,
}));
vi.mock('$server/db/pg-client', () => ({ getCoreDb: () => null }));
// Production pools are drizzle-wrapped (getCoreDb), which changes the json and timestamp
// serializers; open every pool the same way.
const pool = (url: string) => {
  const client = postgres(url, { max: 4, prepare: false, onnotice: () => undefined });
  drizzle(client);
  return client;
};
vi.mock('$server/services/entitlements.service', () => ({
  isEnforced: () => false,
  orgAllowsForConfig: async () => true,
}));
const { GET: hydrateRoute } = await import('../../routes/api/internal/channels/resolved/+server');
const binding = await import('./logical-binding.service');
const pairing = await import('./scoped-pairing.service');
const { importObservations } = await import('./org-observations.service');
const { BindingRefusal, switchFamily, writeOrgAgent, writeOrgCronJob } = binding;

const ORG_A = randomUUID();
const ORG_B = randomUUID();
const replica1 = randomBytes(24).toString('hex');
const replica2 = randomBytes(24).toString('hex');
const sha = (t: string) => createHash('sha256').update(t).digest('hex');
type Family = 'agents' | 'cron' | 'pairing' | 'observations';
const FAMILIES: Family[] = ['agents', 'cron', 'pairing', 'observations'];

async function hydrate(bearer: string) {
  const request = new Request('http://localhost/api/internal/channels/resolved', {
    headers: { authorization: `Bearer ${bearer}` },
  });
  const response = (await hydrateRoute({ locals: {}, request } as never)) as Response;
  return { status: response.status, body: await response.json() };
}

const observe = (legacyRowId: number, agentId: string, text: string) => ({
  legacyRowId,
  agentId,
  observedAt: '2026-12-01T00:00:00.000Z',
  observation: { kind: 'note', text },
});

describe('spec204 restore rehearsal against PostgreSQL', () => {
  let fixture: OperatorNativeChild;
  let controller: Awaited<ReturnType<typeof openDisposablePostgres>>;
  let restoredName: string | null = null;
  let restored: postgres.Sql | null = null;
  const cutover: Record<Family, number> = { agents: 0, cron: 0, pairing: 0, observations: 0 };
  const db = () => restored ?? fixture.owner;
  const workload = async (bearer: string) => {
    const identity = await binding.resolveWorkloadIdentity(`Bearer ${bearer}`);
    if (!identity) throw new Error('workload not resolved');
    return identity;
  };
  const scope = (orgId: string, family: Family) => ({
    orgId,
    gatewayId: GATEWAY,
    cutoverRevision: cutover[family],
  });
  const refusal = (promise: Promise<unknown>) =>
    promise.then(
      () => 'committed',
      (caught) => (caught instanceof BindingRefusal ? caught.code : String(caught)),
    );
  const ledger = async () => ({
    observations: (
      await db()<{ source_lineage: string; legacy_row_id: string; digest: string }[]>`
        select source_lineage, legacy_row_id, digest from org_agent_observations
        where gateway_id = ${GATEWAY} order by source_lineage, legacy_row_id`
    ).map((r) => `${r.source_lineage}/${r.legacy_row_id}/${r.digest.slice(0, 8)}`),
    positions: Object.fromEntries(
      (
        await db()<{ source_lineage: string; acked_row_id: string }[]>`
          select source_lineage, acked_row_id from org_observation_sources
          where gateway_id = ${GATEWAY} order by source_lineage`
      ).map((r) => [r.source_lineage, Number(r.acked_row_id)]),
    ),
    allowFrom: (
      await db()<{ allow_from: string[] }[]>`select allow_from from channels where id = 'ch-a'`
    )[0].allow_from,
    pending: (
      await db()<{ sender_id: string }[]>`
        select sender_id from channel_pairing_requests where channel_id = 'ch-a' order by 1`
    ).map((r) => r.sender_id),
    receipts: (
      await db()<{ sender_id: string; generation: string }[]>`
        select sender_id, generation from channel_pairing_receipts order by 1, 2`
    ).map((r) => `${r.sender_id}@${r.generation}`),
    // Downstream effects a restored ledger must not trigger.
    jobs: Number((await db()<{ n: string }[]>`select count(*) as n from bg_jobs`)[0].n),
  });

  beforeAll(async () => {
    fixture = await openOperatorNativeChild('restore');
    controller = await openDisposablePostgres();
    const owner = fixture.owner;
    for (const migration of MIGRATIONS) {
      await owner.begin((tx) => tx.unsafe(readFileSync(migration, 'utf8')));
    }
    service = pool(fixture.url.href);
    await owner`insert into organizations (id, name) values
      (${ORG_A}, 'Synthetic A'), (${ORG_B}, 'Synthetic B')`;
    await owner`insert into gateway (id, name, url, org_id)
      values (${GATEWAY}, 'logical', 'ws://127.0.0.1:1', ${ORG_A})`;
    await owner`insert into org_binding_placement (org_id, gateway_id, placed_by) values
      (${ORG_A}, ${GATEWAY}, 'synthetic-operator'), (${ORG_B}, ${GATEWAY}, 'synthetic-operator')`;
    await owner`insert into channels (id, tenant_id, gateway_id, type, label, account_id) values
      ('ch-a', ${ORG_A}, ${GATEWAY}, 'telegram', 'A', 'a-1'),
      ('ch-b', ${ORG_B}, ${GATEWAY}, 'telegram', 'B', 'b-1')`;
    await owner`insert into gateway_workload_identity (gateway_id, label, token_sha256) values
      (${GATEWAY}, 'replica-1', ${sha(replica1)}), (${GATEWAY}, 'replica-2', ${sha(replica2)})`;
    // Two independent source stores of org A, each verified by the operator.
    await owner`insert into org_observation_sources (org_id, gateway_id, source_lineage, verified_by)
      values (${ORG_A}, ${GATEWAY}, 'store-one', 'synthetic-operator'),
        (${ORG_A}, ${GATEWAY}, 'store-two', 'synthetic-operator')`;
    for (const family of FAMILIES) {
      cutover[family] = await switchFamily(GATEWAY, family, 'canonical', 0);
    }
  });

  afterAll(async () => {
    await restored?.end({ timeout: 5 }).catch(() => undefined);
    await service?.end({ timeout: 5 }).catch(() => undefined);
    if (restoredName) {
      await controller.owner
        .unsafe(`DROP DATABASE IF EXISTS ${restoredName} WITH (FORCE)`)
        .catch(() => undefined);
    }
    await controller?.close();
    await fixture?.close();
  });

  it('first canonical commits for each family: an agent, a job, an approval and observations', async () => {
    await writeOrgAgent(scope(ORG_A, 'agents'), 'main', { model: 'synthetic' });
    await writeOrgAgent(scope(ORG_B, 'agents'), 'main', { model: 'synthetic-b' });
    await writeOrgCronJob(scope(ORG_A, 'cron'), 'daily', {
      agentId: 'main',
      schedule: '0 9 * * *',
      enabled: true,
    });
    const one = await workload(replica1);
    const selector = {
      channelType: 'telegram',
      accountId: 'a-1',
      cutoverRevision: cutover.pairing,
    };
    const made = await pairing.recordScopedPairing(one, selector, {
      senderId: 'sender-1',
      codeHash: sha('code-1'),
    });
    await pairing.recordScopedPairing(one, selector, {
      senderId: 'sender-2',
      codeHash: sha('code-2'),
    });
    const listed = await pairing.listScopedPairing(one, selector);
    const approved = await pairing.approveScopedPairing(await workload(replica2), selector, {
      requestId: made.requestId!,
      generation: 1,
      codeHash: sha('code-1'),
      bindingRevision: listed.bindingRevision,
    });
    expect(approved.replay).toBe(false);

    // Two stores that both start at legacy row 1, for the same agent and binding.
    const first = await importObservations(
      { ...scope(ORG_A, 'observations'), lineage: 'store-one' },
      [observe(1, 'main', 'alpha')],
    );
    expect(first).toEqual({ acked: [1], held: [], position: 1 });
    // Store two: row 2 names an agent org A does not have; the position stops before it.
    const second = await importObservations(
      { ...scope(ORG_A, 'observations'), lineage: 'store-two' },
      [observe(1, 'main', 'beta'), observe(2, 'helper', 'gamma'), observe(3, 'main', 'delta')],
    );
    expect(second).toEqual({
      acked: [1, 3],
      held: [{ legacyRowId: 2, code: 'unknown-agent' }],
      position: 1,
    });
    // The same row again is a duplicate, a different row under its key a conflict.
    expect(
      await importObservations({ ...scope(ORG_A, 'observations'), lineage: 'store-one' }, [
        observe(1, 'main', 'alpha'),
      ]),
    ).toEqual({ acked: [1], held: [], position: 1 });
    expect(
      await importObservations({ ...scope(ORG_A, 'observations'), lineage: 'store-one' }, [
        observe(1, 'main', 'changed'),
      ]),
    ).toEqual({ acked: [], held: [{ legacyRowId: 1, code: 'conflict' }], position: 1 });
    // An unregistered lineage and another org's lineage are refused.
    expect(
      await refusal(
        importObservations({ ...scope(ORG_A, 'observations'), lineage: 'store-three' }, [
          observe(1, 'main', 'x'),
        ]),
      ),
    ).toBe('unverified-lineage');
    expect(
      await refusal(
        importObservations({ ...scope(ORG_B, 'observations'), lineage: 'store-one' }, [
          observe(1, 'main', 'x'),
        ]),
      ),
    ).toBe('unverified-lineage');
    expect((await ledger()).observations).toHaveLength(3);
  });

  it('holding every family after its first canonical commit refuses writes and preserves state', async () => {
    const before = await ledger();
    const snapshot = await hydrate(replica1);
    for (const family of FAMILIES) {
      cutover[family] = await switchFamily(GATEWAY, family, 'held', cutover[family]);
    }
    const one = await workload(replica1);
    const selector = {
      channelType: 'telegram',
      accountId: 'a-1',
      cutoverRevision: cutover.pairing,
    };
    expect(await refusal(writeOrgAgent(scope(ORG_A, 'agents'), 'main', { model: 'x' }))).toBe(
      'family-held',
    );
    expect(
      await refusal(
        writeOrgCronJob(scope(ORG_A, 'cron'), 'daily', {
          agentId: 'main',
          schedule: '* * * * *',
          enabled: false,
        }),
      ),
    ).toBe('family-held');
    expect(
      await refusal(
        pairing.recordScopedPairing(one, selector, { senderId: 's', codeHash: sha('s') }),
      ),
    ).toBe('family-held');
    expect(
      await refusal(
        importObservations({ ...scope(ORG_A, 'observations'), lineage: 'store-two' }, [
          observe(2, 'main', 'gamma'),
        ]),
      ),
    ).toBe('family-held');
    expect(await ledger()).toEqual(before);
    const held = await hydrate(replica2);
    // Only the family records changed; org revisions and items are those of the snapshot.
    expect({ ...held.body, families: [] }).toEqual({ ...snapshot.body, families: [] });
    expect(held.body.families.map((f: { mode: string }) => f.mode)).toEqual([
      'held',
      'held',
      'held',
      'held',
    ]);
  });

  it('a cold copy restored for both replicas loses, duplicates and relabels nothing', async () => {
    const before = await ledger();
    const heldSnapshot = await hydrate(replica1);
    // Restart: every session to the held database ends, then a new database is copied from it.
    await service.end({ timeout: 5 });
    await controller.owner.unsafe(
      `select pg_terminate_backend(pid) from pg_stat_activity
       where datname = '${fixture.identity.name}' and pid <> pg_backend_pid()`,
    );
    restoredName = `${fixture.identity.name}_cold`;
    // A copy of the full baseline can take longer than the controller's statement timeout.
    const copier = postgres(process.env.MINION_QC_DATABASE_URL!, {
      max: 1,
      prepare: false,
      onnotice: () => undefined,
      connection: { statement_timeout: 0 },
    });
    try {
      await copier.unsafe(
        `CREATE DATABASE ${restoredName} TEMPLATE ${fixture.identity.name} STRATEGY file_copy`,
      );
    } finally {
      await copier.end({ timeout: 5 });
    }
    await controller.owner.unsafe(
      `COMMENT ON DATABASE ${restoredName} IS '${DISPOSABLE_DATABASE_MARKER}'`,
    );
    const url = new URL(fixture.url.href);
    url.pathname = `/${restoredName}`;
    // The original database is gone from here on: the replicas only see the copy.
    await controller.owner.unsafe(
      `ALTER DATABASE ${fixture.identity.name} WITH ALLOW_CONNECTIONS false`,
    );
    restored = postgres(url.href, { max: 1, prepare: false, onnotice: () => undefined });
    service = pool(url.href);

    // Cold cache, and a replica that missed every refresh: both read the held snapshot.
    const one = await hydrate(replica1);
    const two = await hydrate(replica2);
    expect(one).toEqual(heldSnapshot);
    expect(two).toEqual(heldSnapshot);
    expect(await ledger()).toEqual(before);

    // Resume each family from its restored record (never from an assumed revision).
    for (const family of FAMILIES) {
      cutover[family] = await switchFamily(GATEWAY, family, 'canonical', cutover[family]);
    }
    const selector = {
      channelType: 'telegram',
      accountId: 'a-1',
      cutoverRevision: cutover.pairing,
    };
    const w2 = await workload(replica2);
    // The accepted approval is still accepted: a retry returns its receipt and changes nothing,
    // and the consumed request is not revived.
    const [receipt] = await restored<{ request_id: string }[]>`
      select request_id from channel_pairing_receipts where sender_id = 'sender-1'`;
    const retry = await pairing.approveScopedPairing(w2, selector, {
      requestId: receipt.request_id,
      generation: 1,
      codeHash: sha('code-1'),
      bindingRevision: 0,
    });
    expect(retry.replay).toBe(true);
    expect(await ledger()).toEqual(before);

    // Each source replays from the Hub's own position for its lineage. Store one re-sends the
    // row it already holds; store two re-sends everything after position 1, once the missing
    // agent exists.
    await writeOrgAgent(scope(ORG_A, 'agents'), 'helper', { model: 'synthetic' });
    const positions = (await ledger()).positions;
    expect(positions).toEqual({ 'store-one': 1, 'store-two': 1 });
    const replayOne = await importObservations(
      { ...scope(ORG_A, 'observations'), lineage: 'store-one' },
      [observe(1, 'main', 'alpha')],
    );
    const replayTwo = await importObservations(
      { ...scope(ORG_A, 'observations'), lineage: 'store-two' },
      [observe(2, 'helper', 'gamma'), observe(3, 'main', 'delta')],
    );
    expect(replayOne).toEqual({ acked: [1], held: [], position: 1 });
    expect(replayTwo).toEqual({ acked: [2, 3], held: [], position: 3 });
    const after = await ledger();
    expect(after.positions).toEqual({ 'store-one': 1, 'store-two': 3 });
    // Both row-1 observations exist exactly once, under their own lineage.
    expect(after.observations.map((o) => o.split('/').slice(0, 2).join('/'))).toEqual([
      'store-one/1',
      'store-two/1',
      'store-two/2',
      'store-two/3',
    ]);
    expect(after.observations.slice(0, 2)).toEqual(before.observations.slice(0, 2));
    expect({ ...after, observations: [], positions: {} }).toEqual({
      ...before,
      observations: [],
      positions: {},
    });
    // The second pending request survived the restore at its original expiry and is still
    // approvable once at the current revision.
    const listed = await pairing.listScopedPairing(w2, selector);
    expect(listed.requests.map((r) => r.senderId)).toEqual(['sender-2']);
    const second = await pairing.approveScopedPairing(w2, selector, {
      requestId: listed.requests[0].requestId,
      generation: 1,
      codeHash: sha('code-2'),
      bindingRevision: listed.bindingRevision,
    });
    expect(second.replay).toBe(false);
    const final = await ledger();
    expect(final.allowFrom).toEqual(['sender-1', 'sender-2']);
    expect(final.receipts).toEqual(['sender-1@1', 'sender-2@1']);
    expect(final.jobs).toBe(before.jobs);
  }, 180_000);
});
