import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  openOperatorNativeChild,
  type OperatorNativeChild,
} from '$server/test-utils/operator-native-child';

/**
 * Spec 204 S2-T4 (pairing) on a disposable loopback PostgreSQL: a restored baseline child with
 * synthetic non-FACES orgs only. Two replicas of one logical binding are two workload bearers
 * calling the real pairing routes. No Gateway process runs here (v2 consumer: minion-ai #949).
 */
const MIGRATIONS = [
  '../../../supabase/migrations/20261215120000_spec204_logical_binding.sql',
  '../../../supabase/migrations/20261219120000_spec204_pairing_observations.sql',
].map((path) => new URL(path, import.meta.url));
const ROLLBACK = new URL(
  '../../../supabase/scripts/2026-12-19-spec204-pairing-observations-rollback.sql',
  import.meta.url,
);
let service: postgres.Sql;
let legacyClient: postgres.Sql;
let coreDb: unknown;
const GATEWAY = randomUUID();
vi.mock('$server/db/pg-pool', async (load) => ({
  ...(await load<typeof import('$server/db/pg-pool')>()),
  getPgClient: () => service,
}));
vi.mock('$server/db/pg-client', () => ({ getCoreDb: () => coreDb }));
vi.mock('$server/services/gateway.pg.service', () => ({ resolveGatewayId: async () => GATEWAY }));
const { PG_WIRE_OPTIONS } = await import('$server/db/pg-pool');
const pairingRoute = await import('../../routes/api/internal/channels/pairing/+server');
const approveRoute = await import('../../routes/api/internal/channels/pairing/approve/+server');
const { switchFamily } = await import('./logical-binding.service');
const legacy = await import('./channel-pairing.service');

const ORG_A = randomUUID();
const ORG_B = randomUUID();
const ORG_UNPLACED = randomUUID();
const replica1 = randomBytes(24).toString('hex');
const replica2 = randomBytes(24).toString('hex');
const sha = (t: string) => createHash('sha256').update(t).digest('hex');

// Response bodies are JSON (`any` from JSON.parse), read field by field in each case.
type Call = { status: number; body: ReturnType<typeof JSON.parse> | null };
type Listed = { requestId: string; senderId: string; codeHash: string; generation: number };
async function call(
  handler: (event: never) => Promise<Response>,
  bearer: string | null,
  init: {
    method: 'GET' | 'POST';
    query?: Record<string, unknown>;
    body?: unknown;
    locals?: Record<string, unknown>;
  },
): Promise<Call> {
  const url = new URL('http://localhost/api/internal/channels/pairing');
  for (const [k, v] of Object.entries(init.query ?? {})) url.searchParams.set(k, String(v));
  const request = new Request(url, {
    method: init.method,
    headers: bearer ? { authorization: `Bearer ${bearer}` } : {},
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  try {
    const response = await handler({ locals: init.locals ?? {}, request, url } as never);
    return { status: response.status, body: await response.json() };
  } catch (caught) {
    return { status: (caught as { status: number }).status, body: null };
  }
}

describe('spec204 scoped pairing against PostgreSQL', () => {
  let fixture: OperatorNativeChild;
  let cutover = 0;
  const select = (accountId: string, type = 'telegram') => ({
    channelType: type,
    accountId,
    cutoverRevision: cutover,
  });
  const list = (bearer: string, accountId: string) =>
    call(pairingRoute.GET as never, bearer, { method: 'GET', query: select(accountId) });
  const record = (bearer: string, accountId: string, senderId: string, code: string) =>
    call(pairingRoute.POST as never, bearer, {
      method: 'POST',
      body: { ...select(accountId), senderId, codeHash: sha(code) },
    });
  const approve = (
    bearer: string,
    accountId: string,
    input: { requestId: string; generation: number; code: string; bindingRevision: number },
  ) =>
    call(approveRoute.POST as never, bearer, {
      method: 'POST',
      body: {
        ...select(accountId),
        requestId: input.requestId,
        generation: input.generation,
        codeHash: sha(input.code),
        bindingRevision: input.bindingRevision,
      },
    });
  const durable = async (channelId: string) => {
    const [channel] = await fixture.owner<{ allow_from: string[]; updated_at: Date | string }[]>`
      select allow_from, updated_at from channels where id = ${channelId}`;
    const pending = await fixture.owner<{ sender_id: string; generation: string }[]>`
      select sender_id, generation from channel_pairing_requests
      where channel_id = ${channelId} order by sender_id`;
    const receipts = await fixture.owner<{ sender_id: string; generation: string }[]>`
      select sender_id, generation from channel_pairing_receipts
      where channel_id = ${channelId} order by sender_id, generation`;
    const [rev] = await fixture.owner<{ revision: string }[]>`
      select r.revision from gateway_org_revision r join channels c on c.tenant_id = r.org_id
      where c.id = ${channelId} and r.gateway_id = ${GATEWAY}`;
    return {
      allowFrom: channel.allow_from,
      updatedAt: new Date(channel.updated_at).toISOString(),
      pending: pending.map((p) => `${p.sender_id}@${p.generation}`),
      receipts: receipts.map((r) => `${r.sender_id}@${r.generation}`),
      revision: Number(rev?.revision ?? 0),
    };
  };
  const allRows = async () => ({
    requests: await fixture.owner`select * from channel_pairing_requests order by id`,
    receipts: await fixture.owner`select * from channel_pairing_receipts order by request_id`,
    channels: await fixture.owner`select id, allow_from, updated_at from channels order by id`,
    revisions: await fixture.owner`select * from gateway_org_revision order by org_id`,
  });

  beforeAll(async () => {
    fixture = await openOperatorNativeChild('pairing');
    const owner = fixture.owner;
    for (const migration of MIGRATIONS) {
      await owner.begin((tx) => tx.unsafe(readFileSync(migration, 'utf8')));
    }
    // Production wire options on a bare pool, as getPgClient() opens it. The legacy service reads
    // through drizzle, which rewrites its client's parsers, so it gets a client of its own.
    service = postgres(fixture.url.href, { ...PG_WIRE_OPTIONS, max: 4 });
    legacyClient = postgres(fixture.url.href, { ...PG_WIRE_OPTIONS, max: 2 });
    coreDb = drizzle(legacyClient);
    await owner`insert into organizations (id, name) values
      (${ORG_A}, 'Synthetic A'), (${ORG_B}, 'Synthetic B'), (${ORG_UNPLACED}, 'Synthetic C')`;
    await owner`insert into gateway (id, name, url, org_id)
      values (${GATEWAY}, 'logical', 'ws://127.0.0.1:1', ${ORG_A})`;
    await owner`insert into org_binding_placement (org_id, gateway_id, placed_by) values
      (${ORG_A}, ${GATEWAY}, 'synthetic-operator'), (${ORG_B}, ${GATEWAY}, 'synthetic-operator')`;
    // A and B each have their own account; both claim `shared-1`; the third org is unplaced.
    await owner`insert into channels (id, tenant_id, gateway_id, type, label, account_id) values
      ('ch-a', ${ORG_A}, ${GATEWAY}, 'telegram', 'A', 'a-1'),
      ('ch-a2', ${ORG_A}, ${GATEWAY}, 'telegram', 'A second', 'a-2'),
      ('ch-b', ${ORG_B}, ${GATEWAY}, 'telegram', 'B', 'b-1'),
      ('ch-a-shared', ${ORG_A}, ${GATEWAY}, 'telegram', 'A shared', 'shared-1'),
      ('ch-b-shared', ${ORG_B}, ${GATEWAY}, 'telegram', 'B shared', 'shared-1'),
      ('ch-c', ${ORG_UNPLACED}, ${GATEWAY}, 'telegram', 'C', 'c-1')`;
    await owner`insert into gateway_workload_identity (gateway_id, label, token_sha256) values
      (${GATEWAY}, 'replica-1', ${sha(replica1)}), (${GATEWAY}, 'replica-2', ${sha(replica2)})`;
    // A legacy pending row of org B on org A's account: never adopted, served or pruned.
    await owner`insert into channel_pairing_requests (tenant_id, gateway_id, channel_type,
        account_id, sender_id, code_hash, created_at)
      values (${ORG_B}, ${GATEWAY}, 'telegram', 'a-1', 'foreign', ${sha('x')}, now() - interval '2 hours')`;
  });

  afterAll(async () => {
    await service?.end({ timeout: 5 }).catch(() => undefined);
    await legacyClient?.end({ timeout: 5 }).catch(() => undefined);
    await fixture?.close();
  });

  it('refuses every scoped path while pairing is incumbent or held, and writes nothing', async () => {
    const before = await allRows();
    cutover = 1;
    expect((await list(replica1, 'a-1')).body).toEqual({ refused: 'family-incumbent' });
    cutover = await switchFamily(GATEWAY, 'pairing', 'held', 0);
    expect((await record(replica1, 'a-1', 'sender-1', 'c1')).body).toEqual({
      refused: 'family-held',
    });
    cutover = await switchFamily(GATEWAY, 'pairing', 'canonical', cutover);
    cutover -= 1;
    expect((await record(replica2, 'a-1', 'sender-1', 'c1')).body).toEqual({
      refused: 'stale-cutover',
    });
    cutover += 1;
    expect(await allRows()).toEqual(before);
  });

  it('matching selectors across A and B stay apart; a shared or unplaced account is refused before any write', async () => {
    const before = await allRows();
    expect((await record(replica1, 'shared-1', 'sender-1', 'c1')).body).toEqual({
      refused: 'ambiguous-channel',
    });
    expect((await list(replica2, 'shared-1')).body).toEqual({ refused: 'ambiguous-channel' });
    expect((await record(replica1, 'c-1', 'sender-1', 'c1')).body).toEqual({
      refused: 'not-placed',
    });
    expect((await record(replica1, 'missing', 'sender-1', 'c1')).body).toEqual({
      refused: 'unknown-channel',
    });
    expect(await allRows()).toEqual(before);

    // The same sender ID asks on A's account through replica 1 and on B's through replica 2.
    const a = await record(replica1, 'a-1', 'sender-1', 'code-a');
    const b = await record(replica2, 'b-1', 'sender-1', 'code-b');
    expect(a.body).toMatchObject({ created: true, generation: 1 });
    expect(b.body).toMatchObject({ created: true, generation: 1 });
    const seenA = await list(replica2, 'a-1');
    const seenB = await list(replica1, 'b-1');
    expect(seenA.body!.requests.map((r: Listed) => [r.senderId, r.codeHash])).toEqual([
      ['sender-1', sha('code-a')],
    ]);
    expect(seenB.body!.requests.map((r: Listed) => [r.senderId, r.codeHash])).toEqual([
      ['sender-1', sha('code-b')],
    ]);
    // Both replicas read the same state for the same channel.
    expect(await list(replica1, 'a-1')).toEqual(seenA);
    // The foreign legacy row on A's account is still there, untouched and unserved.
    const [foreign] = await fixture.owner<{ channel_id: string | null }[]>`
      select channel_id from channel_pairing_requests where sender_id = 'foreign'`;
    expect(foreign).toEqual({ channel_id: null });
  });

  it('concurrent approvals from both replicas commit one allowlist change and one receipt', async () => {
    const { body } = await list(replica1, 'a-1');
    const request = body!.requests[0];
    const input = {
      requestId: request.requestId,
      generation: request.generation,
      code: 'code-a',
      bindingRevision: body!.bindingRevision,
    };
    const [one, two] = await Promise.all([
      approve(replica1, 'a-1', input),
      approve(replica2, 'a-1', input),
    ]);
    expect([one.status, two.status]).toEqual([200, 200]);
    expect([one.body!.replay, two.body!.replay].sort()).toEqual([false, true]);
    expect(one.body!.receipt).toEqual(two.body!.receipt);
    expect(one.body!.receipt).toMatchObject({ senderId: 'sender-1', generation: 1 });
    const after = await durable('ch-a');
    expect(after).toMatchObject({
      allowFrom: ['sender-1'],
      pending: [],
      receipts: ['sender-1@1'],
      revision: body!.bindingRevision + 1,
    });
    // B's request with the same sender ID is untouched.
    expect(await durable('ch-b')).toMatchObject({ allowFrom: [], pending: ['sender-1@1'] });

    // Two different requests of one channel approved at once with the same revision: one
    // commits, the other is stale and commits nothing; a retry at the new revision commits.
    await record(replica1, 'a-1', 'sender-2', 'code-2');
    await record(replica2, 'a-1', 'sender-3', 'code-3');
    const fresh = await list(replica1, 'a-1');
    const reqs = Object.fromEntries(fresh.body!.requests.map((r: Listed) => [r.senderId, r]));
    const at = (sender: string, code: string) => ({
      requestId: reqs[sender].requestId,
      generation: 1,
      code,
      bindingRevision: fresh.body!.bindingRevision,
    });
    const raced = await Promise.all([
      approve(replica1, 'a-1', at('sender-2', 'code-2')),
      approve(replica2, 'a-1', at('sender-3', 'code-3')),
    ]);
    expect(raced.map((r) => r.body!.refused ?? 'committed').sort()).toEqual([
      'committed',
      'stale-binding',
    ]);
    const loser = raced[0].body!.refused ? 'sender-2' : 'sender-3';
    const mid = await durable('ch-a');
    expect(mid.allowFrom).toHaveLength(2);
    expect(mid.pending).toEqual([`${loser}@1`]);
    const retry = await list(replica2, 'a-1');
    const again = await approve(replica2, 'a-1', {
      ...at(loser, loser === 'sender-2' ? 'code-2' : 'code-3'),
      bindingRevision: retry.body!.bindingRevision,
    });
    expect(again.body).toMatchObject({ replay: false });
    expect((await durable('ch-a')).allowFrom.sort()).toEqual(['sender-1', 'sender-2', 'sender-3']);
  });

  it('a binding change or a revoked placement before commit refuses the approval and writes nothing', async () => {
    await record(replica1, 'b-1', 'sender-9', 'code-9');
    const seen = await list(replica1, 'b-1');
    const request = seen.body!.requests.find((r: Listed) => r.senderId === 'sender-9');
    const input = {
      requestId: request.requestId,
      generation: 1,
      code: 'code-9',
      bindingRevision: seen.body!.bindingRevision,
    };
    // Another channel edit of org B commits after the replica read its revision.
    await fixture.owner`update channels set require_mention = false where id = 'ch-b'`;
    const before = await durable('ch-b');
    expect((await approve(replica2, 'b-1', input)).body).toEqual({ refused: 'stale-binding' });
    expect(await durable('ch-b')).toEqual(before);

    // The placement is revoked while the approval is in flight: it waits, then commits nothing.
    const fresh = { ...input, bindingRevision: before.revision };
    const revoker = postgres(fixture.url.href, { max: 1, prepare: false, onnotice: () => {} });
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const lockTaken = new Promise<void>((resolve) => (locked = resolve));
    const revoking = revoker.begin(async (tx) => {
      await tx`delete from org_binding_placement where org_id = ${ORG_B} and gateway_id = ${GATEWAY}`;
      locked();
      await released;
    });
    await lockTaken;
    let settled = false;
    const approving = approve(replica1, 'b-1', fresh).then((r) => ((settled = true), r));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(settled).toBe(false);
    release();
    await revoking;
    expect((await approving).body).toEqual({ refused: 'not-placed' });
    expect(await durable('ch-b')).toEqual(before);
    await revoker.end({ timeout: 5 });
    await fixture.owner`insert into org_binding_placement (org_id, gateway_id, placed_by)
      values (${ORG_B}, ${GATEWAY}, 'synthetic-operator')`;

    // A revoked replica is refused at the door.
    await fixture.owner`update gateway_workload_identity set revoked_at = now()
      where token_sha256 = ${sha(replica2)}`;
    expect((await approve(replica2, 'b-1', fresh)).status).toBe(401);
    expect((await list(replica2, 'b-1')).status).toBe(401);
    await fixture.owner`update gateway_workload_identity set revoked_at = null
      where token_sha256 = ${sha(replica2)}`;
    expect(await durable('ch-b')).toEqual(before);
  });

  it('a refresh issues a new generation at the original expiry and the old code cannot consume it', async () => {
    const first = await record(replica1, 'a-2', 'sender-r', 'old-code');
    const listed = await list(replica1, 'a-2');
    const original = listed.body!.requests[0];
    const refreshed = await record(replica2, 'a-2', 'sender-r', 'new-code');
    expect(refreshed.body).toEqual({
      created: false,
      requestId: first.body!.requestId,
      generation: 2,
    });
    const now = (await list(replica2, 'a-2')).body!;
    expect(now.requests).toHaveLength(1);
    expect(now.requests[0]).toMatchObject({ generation: 2, expiresAt: original.expiresAt });
    const base = { requestId: original.requestId, bindingRevision: now.bindingRevision };
    const before = await durable('ch-a2');
    expect(
      (await approve(replica1, 'a-2', { ...base, generation: 1, code: 'old-code' })).body,
    ).toEqual({ refused: 'stale-request' });
    expect(
      (await approve(replica1, 'a-2', { ...base, generation: 2, code: 'old-code' })).body,
    ).toEqual({ refused: 'code-mismatch' });
    expect(await durable('ch-a2')).toEqual(before);
    const ok = await approve(replica2, 'a-2', { ...base, generation: 2, code: 'new-code' });
    expect(ok.body).toMatchObject({ replay: false, receipt: { generation: 2 } });
    expect(await durable('ch-a2')).toMatchObject({
      allowFrom: ['sender-r'],
      pending: [],
      receipts: ['sender-r@2'],
    });
  });

  it('prunes only the scoped channel, refuses an expired request, and a replay changes nothing', async () => {
    await record(replica1, 'a-2', 'sender-x', 'code-x');
    await record(replica1, 'b-1', 'sender-y', 'code-y');
    await fixture.owner`update channel_pairing_requests set expires_at = now() - interval '1 second'
      where sender_id in ('sender-x', 'sender-y')`;
    const [expired] = await fixture.owner<{ id: string }[]>`
      select id from channel_pairing_requests where sender_id = 'sender-x'`;
    const listed = await list(replica2, 'a-2');
    expect(listed.body!.requests).toEqual([]);
    // B's expired request is still stored: the prune touched only the listed channel.
    expect((await durable('ch-b')).pending).toContain('sender-y@1');
    expect(
      (
        await approve(replica1, 'a-2', {
          requestId: expired.id,
          generation: 1,
          code: 'code-x',
          bindingRevision: listed.body!.bindingRevision,
        })
      ).body,
    ).toEqual({ refused: 'unknown-request' });

    // Replaying the committed approval of `sender-r` returns its receipt and changes nothing.
    const [done] = await fixture.owner<{ request_id: string }[]>`
      select request_id from channel_pairing_receipts where sender_id = 'sender-r'`;
    const before = await durable('ch-a2');
    const replay = await approve(replica1, 'a-2', {
      requestId: done.request_id,
      generation: 2,
      code: 'new-code',
      bindingRevision: 0,
    });
    expect(replay.body).toMatchObject({ replay: true, receipt: { senderId: 'sender-r' } });
    expect(await durable('ch-a2')).toEqual(before);
    // A receipt never answers for another channel.
    expect(
      (
        await approve(replica1, 'b-1', {
          requestId: done.request_id,
          generation: 2,
          code: 'new-code',
          bindingRevision: 0,
        })
      ).body,
    ).toEqual({ refused: 'unknown-request' });
  });

  it('leaves the legacy gateway-token path unchanged and gives browser roles no access', async () => {
    await legacy.upsertPairingRequest(
      { gatewayId: GATEWAY, channelType: 'telegram', accountId: 'a-2' },
      { senderId: 'legacy-sender', codeHash: sha('l') },
    );
    const [row] = await fixture.owner`
      select channel_id, generation, expires_at from channel_pairing_requests
      where sender_id = 'legacy-sender'`;
    expect(row).toEqual({ channel_id: null, generation: '1', expires_at: null });
    // A gateway token wins over a workload bearer sent with it: the legacy answer, no adoption.
    const both = await call(pairingRoute.GET as never, replica1, {
      method: 'GET',
      query: select('a-2'),
      locals: { serverId: 'legacy-server', tenantCtx: { tenantId: ORG_A } },
    });
    expect(both.status).toBe(200);
    expect(both.body.requests).toEqual(expect.any(Array));
    expect(both.body.bindingRevision).toBeUndefined();
    const [still] = await fixture.owner<{ channel_id: string | null }[]>`
      select channel_id from channel_pairing_requests where sender_id = 'legacy-sender'`;
    expect(still.channel_id).toBeNull();
    const unauth = await call(pairingRoute.GET as never, null, {
      method: 'GET',
      query: select('b-1'),
    });
    expect(unauth.status).toBe(401);
    for (const role of ['anon', 'authenticated']) {
      for (const table of [
        'channel_pairing_receipts',
        'org_observation_sources',
        'org_agent_observations',
      ]) {
        const [grant] = await fixture.owner<{ ok: boolean }[]>`
          select has_table_privilege(${role}, ${`public.${table}`}, 'select') as ok`;
        expect(grant.ok).toBe(false);
      }
    }
    const rls = await fixture.owner<{ on: boolean; forced: boolean }[]>`
      select relrowsecurity as on, relforcerowsecurity as forced from pg_class
      where oid in ('public.channel_pairing_receipts'::regclass,
        'public.org_observation_sources'::regclass, 'public.org_agent_observations'::regclass)`;
    expect(rls).toEqual(Array(3).fill({ on: true, forced: true }));
  });

  it('rolls back with the undo script and re-applies cleanly', async () => {
    const owner = fixture.owner;
    const NEW = ['channel_id', 'generation', 'expires_at'];
    const original = (rows: Record<string, unknown>[]) =>
      rows.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => !NEW.includes(k))));
    const tables = () => owner<{ a: string | null; b: string | null; c: string | null }[]>`
      select to_regclass('public.channel_pairing_receipts')::text as a,
        to_regclass('public.org_observation_sources')::text as b,
        to_regclass('public.org_agent_observations')::text as c`;
    const familyCheck = async () =>
      (
        await owner<{ def: string }[]>`select pg_get_constraintdef(oid) as def from pg_constraint
          where conname = 'gateway_family_cutover_family_check'`
      )[0].def;
    const before = original(await owner`select * from channel_pairing_requests order by id`);
    expect(before.length).toBeGreaterThan(0);

    const undo = () => owner.begin((tx) => tx.unsafe(readFileSync(ROLLBACK, 'utf8')));
    await undo();
    await undo(); // running it twice is safe
    expect(await owner`select * from channel_pairing_requests order by id`).toEqual(before);
    expect(await tables()).toEqual([{ a: null, b: null, c: null }]);
    expect(await familyCheck()).not.toMatch(/pairing|observations/);
    await legacy.upsertPairingRequest(
      { gatewayId: GATEWAY, channelType: 'telegram', accountId: 'a-2' },
      { senderId: 'after-rollback', codeHash: sha('r') },
    );

    // A live reader on the table: the migration gives up at its 2 s lock timeout and adds nothing.
    const reader = postgres(fixture.url.href, {
      max: 1,
      prepare: false,
      onnotice: () => undefined,
    });
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const taken = new Promise<void>((resolve) => (locked = resolve));
    const holding = reader.begin(async (tx) => {
      await tx`select 1 from channel_pairing_requests limit 1`;
      locked();
      await held;
    });
    await taken;
    const apply = () => owner.begin((tx) => tx.unsafe(readFileSync(MIGRATIONS[1], 'utf8')));
    const started = Date.now();
    const refused = await apply().then(
      () => null,
      (caught: { code?: string }) => caught,
    );
    const waited = Date.now() - started;
    release();
    await holding;
    await reader.end({ timeout: 5 });
    expect(refused?.code).toBe('55P03');
    expect(waited).toBeLessThan(4000);
    expect(await tables()).toEqual([{ a: null, b: null, c: null }]);

    await apply();
    await apply(); // re-applying is idempotent
    expect(await tables()).toEqual([
      {
        a: 'channel_pairing_receipts',
        b: 'org_observation_sources',
        c: 'org_agent_observations',
      },
    ]);
    expect(await familyCheck()).toMatch(/pairing.*observations/);
    const after = await owner`select * from channel_pairing_requests order by id`;
    expect(original(after.filter((r) => r.sender_id !== 'after-rollback'))).toEqual(before);
    expect(after.map((r) => [r.channel_id, r.generation, r.expires_at])).toEqual(
      after.map(() => [null, '1', null]),
    );
  });
});
