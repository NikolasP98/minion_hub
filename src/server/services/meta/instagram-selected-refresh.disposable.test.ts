import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { drizzle } from 'drizzle-orm/postgres-js';
import * as schema from '@minion-stack/db/pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { openDisposablePostgres } from '../../../../scripts/qc/disposable-postgres';
import { decrypt, encrypt } from '$server/auth/crypto';
import type { CoreCtx } from '$server/auth/core-ctx';
import type { MetaAsset, MetaConnection } from '$server/db/pg-meta-schema';
import { updateInstagramPreference, type InstagramRuntime } from './instagram-policy.service';
import { InstagramLanePaused, instagramSyncLane } from './instagram-sync-lane';
import {
  instagramGrantEvidence,
  instagramQaManager,
  instagramRefreshClaimKey,
  instagramRefreshRetryKey,
} from './instagram-qa-owner';
import { completeInstagramOAuth, prepareInstagramOAuth } from './instagram-qualified-oauth';
import { readInstagramOAuthIntent, signInstagramOAuthIntent } from './instagram-oauth-intent';
import { InstagramRefreshDeferred, refreshSelectedInstagram } from './instagram-selected-refresh';
import { claimJob, leaseFor } from './meta-sync-jobs.service';
import { startMetaJobExecution } from './meta-sync-execution';
import { selectMetaSyncTargets } from './meta-sync-targets';

const boundary = vi.hoisted(() => ({
  beforeAccept: null as (() => Promise<void>) | null,
  manage: true,
  zeroSend: false,
}));
vi.mock('../rbac.service', async (load) => {
  const actual = await load<typeof import('../rbac.service')>();
  return {
    ...actual,
    resolveFreshOperatorCapabilitiesForWriteInTransaction: vi.fn(async () => ({
      capabilities: {
        can: (area: string, operation: string) =>
          boundary.manage && area === 'ads' && operation === 'manage',
      },
    })),
  };
});
vi.mock('./instagram-provider-transport', async (load) => {
  const actual = await load<typeof import('./instagram-provider-transport')>();
  return {
    ...actual,
    submitInstagramRequest: (async (url, init, handoff) => {
      if (boundary.zeroSend)
        throw Object.assign(new Error('Fixture socket refused'), { code: 'ECONNREFUSED' });
      return actual.submitInstagramRequest(url, init, async (accept) => {
        await boundary.beforeAccept?.();
        return handoff(accept);
      });
    }) satisfies typeof actual.submitInstagramRequest,
  };
});

const enabled = process.env.REQUIRE_INSTAGRAM_REFRESH_POSTGRES === '1';
const alpha = '68778d95-86e2-594c-9994-f85cf4f3804e';
const beta = '2a885547-7ea0-5e8b-9ab4-48722931e527';
const account = '17841400000000001';
const scopes = ['instagram_business_basic', 'instagram_business_manage_messages'];
const runtime: InstagramRuntime = {
  cohort: new Set([alpha, beta]),
  hubArtifact: 'synthetic-writer',
  workerArtifact: 'synthetic-worker',
  localArtifact: 'synthetic-worker',
  role: 'worker',
};
let db: Awaited<ReturnType<typeof openDisposablePostgres>>;
let first: CoreCtx;
let second: CoreCtx;
let listener: Server;
let calls: number;
let paths: string[] = [];
let holdReply: (() => Promise<void>) | null = null;
let shortResult: Record<string, unknown> = {};

function barrier() {
  let release!: () => void;
  const reached = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { reached, release };
}

beforeAll(async () => {
  if (!enabled) return;
  db = await openDisposablePostgres();
  await db.owner.unsafe(
    'create role app_ledger; create role anon; create role authenticated; create role service_role;',
  );
  for (const name of [
    '20260704150000_meta.sql',
    '20260705120000_meta_post_media.sql',
    '20261003100000_meta_sync_leases.sql',
    '20261212140000_hub_instagram_preferences.sql',
    '20261212150000_meta_sync_target_progress.sql',
  ]) {
    await db.owner.unsafe(
      readFileSync(new URL(`../../../../supabase/migrations/${name}`, import.meta.url), 'utf8'),
    );
  }
  await db.owner`create table profiles (id uuid primary key, role text not null)`;
  await db.owner`grant select on profiles to app_ledger`;
  await db.owner`insert into profiles values (${instagramQaManager}, 'member')`;
  await db.owner.unsafe(`create table crm_settings (
    org_id text primary key, value jsonb not null, updated_at timestamptz not null default now()
  ); grant select, update on crm_settings to app_ledger;`);
  await db.owner`insert into hub_instagram_preferences
    (org_id,receipt_id,hub_artifact,worker_artifact,qualified_until) values
    (${alpha},'synthetic-alpha',${runtime.hubArtifact},${runtime.workerArtifact},now() + interval '1 hour'),
    (${beta},'synthetic-beta',${runtime.hubArtifact},${runtime.workerArtifact},now() + interval '1 hour')`;
  first = { db: drizzle(db.createConnection(), { schema }), tenantId: alpha };
  second = { db: drizzle(db.createConnection(), { schema }), tenantId: alpha };
  vi.stubEnv('ENCRYPTION_KEY', 'spec202-native-fixture-encryption-only');
  vi.stubEnv('META_IG_APP_ID', 'synthetic-app-only');
  vi.stubEnv('HUB_INSTAGRAM_INTENT_SECRET', 'synthetic-fixture-intent-secret-only-123');
  vi.stubEnv('META_IG_APP_SECRET', 'synthetic-app-secret-only');
  listener = createServer((req, res) => {
    const target = new URL(req.url!, 'http://127.0.0.1');
    paths.push(target.pathname);
    calls += 1;
    const send = () => {
      res.setHeader('content-type', 'application/json');
      const result =
        target.pathname === '/oauth/access_token'
          ? shortResult
          : { access_token: 'synthetic-refreshed-only', expires_in: 3600000 };
      res.end(JSON.stringify(result));
    };
    if (holdReply) void holdReply().then(send);
    else send();
  });
  await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
  vi.stubEnv(
    'HUB_INSTAGRAM_QA_PROVIDER_ORIGIN',
    `http://127.0.0.1:${(listener.address() as AddressInfo).port}`,
  );
}, 30000);

afterAll(async () => {
  vi.unstubAllEnvs();
  if (listener) {
    listener.closeAllConnections();
    await new Promise<void>((resolve) => listener.close(() => resolve()));
  }
  await db?.close();
});

async function setup() {
  calls = 0;
  paths = [];
  const connectionId = randomUUID();
  const assetId = randomUUID();
  const { ciphertext, iv } = encrypt('synthetic-old-only');
  await db.owner`delete from meta_sync_jobs where org_id = ${alpha}`;
  await db.owner`delete from meta_connections where org_id = ${alpha}`;
  await db.owner`update hub_instagram_preferences set enabled = true, revision = 0 where org_id = ${alpha}`;
  await db.owner`insert into meta_connections
    (id,org_id,kind,fb_user_id,token_ciphertext,token_iv,token_expires_at,granted_scopes)
    values (${connectionId},${alpha},'ig_login',${account},${ciphertext},${iv},now() + interval '1 day',${db.owner.json(scopes)})`;
  const meta = {
    instagramQaGrants: instagramGrantEvidence(
      account,
      { tokenCiphertext: ciphertext, tokenIv: iv },
      scopes,
    ),
  };
  await db.owner`insert into meta_assets (id,org_id,connection_id,kind,external_id,meta)
    values (${assetId},${alpha},${connectionId},'ig',${account},${db.owner.json(meta)})`;
  const asset = {
    id: assetId,
    orgId: alpha,
    kind: 'ig',
    connectionId,
    externalId: account,
    parentPageId: null,
    enabled: true,
    meta,
    pageTokenIv: null,
    pageTokenCiphertext: null,
  } as MetaAsset;
  const [{ expiry, updated }] =
    await db.owner`select token_expires_at as expiry, updated_at as updated from meta_connections where id = ${connectionId}`;
  const connection = {
    id: connectionId,
    orgId: alpha,
    kind: 'ig_login',
    fbUserId: account,
    status: 'active',
    connectedBy: null,
    tokenCiphertext: ciphertext,
    tokenIv: iv,
    tokenExpiresAt: expiry,
    grantedScopes: scopes,
    updatedAt: updated,
  } as MetaConnection;
  const targets = selectMetaSyncTargets(
    { mode: 'qualified', enabled: true, revision: 0 },
    [asset],
    [connection],
    [],
    new Date(),
  );
  const [{ id: posts }] =
    await db.owner`insert into meta_sync_jobs (org_id, kind) values (${alpha}, 'posts') returning id`;
  const [{ id: messages }] =
    await db.owner`insert into meta_sync_jobs (org_id, kind) values (${alpha}, 'messages') returning id`;
  const selected = await claimJob(first, posts, randomUUID());
  const sibling = await claimJob(second, messages, randomUUID());
  expect(selected?.leaseOwner).toBeTruthy();
  expect(sibling?.leaseOwner).toBeTruthy();
  const run = startMetaJobExecution(first, selected!, leaseFor(selected!), async () => true);
  const alternate = startMetaJobExecution(second, sibling!, leaseFor(sibling!), async () => true);
  return {
    run,
    alternate,
    posts: targets.find((t) => t.kind === 'posts')!,
    messages: targets.find((t) => t.kind === 'messages')!,
    connectionId,
    before: () =>
      db.owner`select status, token_ciphertext, token_iv, token_expires_at from meta_connections where id = ${connectionId}`,
    metadata: async () =>
      (await db.owner`select meta from meta_assets where id = ${assetId}`)[0]?.meta,
  };
}

it.runIf(enabled).each(['posts', 'messages'] as const)(
  'serializes live refresh leases with %s owning the first handoff',
  async (kind) => {
    const fx = await setup();
    const [owner, rival, ownerTarget, rivalTarget, ownerCtx, rivalCtx] =
      kind === 'posts'
        ? ([fx.run, fx.alternate, fx.posts, fx.messages, first, second] as const)
        : ([fx.alternate, fx.run, fx.messages, fx.posts, second, first] as const);
    const paused = barrier();
    const release = barrier();
    boundary.beforeAccept = async () => {
      paused.release();
      await release.reached;
    };
    const before = await fx.before();
    const work = refreshSelectedInstagram(ownerCtx, runtime, owner, ownerTarget);
    try {
      await Promise.race([paused.reached, work]);
      expect(owner.lease.ownerId).not.toBe(rival.lease.ownerId);
      expect(await fx.metadata()).toMatchObject({
        [instagramRefreshClaimKey]: { state: 'reserved', jobId: owner.lease.jobId },
      });
      await expect(
        refreshSelectedInstagram(rivalCtx, runtime, rival, rivalTarget),
      ).rejects.toBeInstanceOf(InstagramLanePaused);
      expect(calls).toBe(0);
      expect(await fx.before()).toEqual(before);
      expect(await db.owner`select job_id from meta_sync_target_progress`).toEqual([]);
      release.release();
      const fresh = await work;
      expect(paths).toEqual(['/refresh_access_token']);
      expect(decrypt(fresh.connection.tokenCiphertext!, fresh.connection.tokenIv!)).toBe(
        'synthetic-refreshed-only',
      );
      expect(await fx.metadata()).not.toHaveProperty(instagramRefreshClaimKey);
    } finally {
      release.release();
      await Promise.allSettled([work, fx.run.stop(), fx.alternate.stop()]);
      boundary.beforeAccept = null;
    }
  },
  15000,
);

it.runIf(enabled)(
  'discards a prepared refresh after Off and permits a fresh owner after On',
  async () => {
    const fx = await setup();
    const paused = barrier();
    const release = barrier();
    boundary.beforeAccept = async () => {
      paused.release();
      await release.reached;
    };
    const before = await fx.before();
    const work = refreshSelectedInstagram(first, runtime, fx.run, fx.posts);
    try {
      await Promise.race([paused.reached, work]);
      expect(await updateInstagramPreference(second, runtime, 0, false)).toMatchObject({
        status: 'changed',
      });
      release.release();
      await expect(work).rejects.toBeInstanceOf(InstagramLanePaused);
      expect(calls).toBe(0);
      expect(await fx.before()).toEqual(before);
      expect(await fx.metadata()).not.toHaveProperty(instagramRefreshClaimKey);
      expect(await fx.metadata()).not.toHaveProperty(instagramRefreshRetryKey);
      boundary.beforeAccept = null;
      expect(await updateInstagramPreference(second, runtime, 1, true)).toMatchObject({
        status: 'changed',
      });
      await refreshSelectedInstagram(second, runtime, fx.alternate, {
        ...fx.messages,
        revision: 2,
      });
      expect(paths).toEqual(['/refresh_access_token']);
    } finally {
      release.release();
      await Promise.allSettled([work, fx.run.stop(), fx.alternate.stop()]);
      boundary.beforeAccept = null;
    }
  },
  15000,
);

it.runIf(enabled)(
  'retains an unresolved accepted attempt across Off and On without replaying it',
  async () => {
    const fx = await setup();
    const accepted = barrier();
    const reply = barrier();
    holdReply = () => {
      accepted.release();
      return reply.reached;
    };
    const before = await fx.before();
    const work = refreshSelectedInstagram(first, runtime, fx.run, fx.posts);
    try {
      await Promise.race([accepted.reached, work]);
      expect(paths).toEqual(['/refresh_access_token']);
      expect(await updateInstagramPreference(second, runtime, 0, false)).toMatchObject({
        status: 'changed',
      });
      expect(await updateInstagramPreference(second, runtime, 1, true)).toMatchObject({
        status: 'changed',
      });
      reply.release();
      await expect(work).rejects.toBeInstanceOf(InstagramLanePaused);
      expect(await fx.before()).toEqual(before);
      expect(await fx.metadata()).toMatchObject({
        [instagramRefreshClaimKey]: { state: 'unresolved' },
      });
      await expect(
        refreshSelectedInstagram(second, runtime, fx.alternate, { ...fx.messages, revision: 2 }),
      ).rejects.toBeInstanceOf(InstagramLanePaused);
      expect(paths).toEqual(['/refresh_access_token']);
      expect(await db.owner`select job_id from meta_sync_target_progress`).toEqual([]);
      expect(await db.owner`select id from meta_post_insights`).toEqual([]);
    } finally {
      reply.release();
      await Promise.allSettled([work, fx.run.stop(), fx.alternate.stop()]);
      holdReply = null;
    }
  },
  15000,
);

it.runIf(enabled)(
  'keeps the winning credential after a refresh result loses durable authority',
  async () => {
    const fx = await setup();
    const accepted = barrier();
    const reply = barrier();
    holdReply = () => {
      accepted.release();
      return reply.reached;
    };
    const work = refreshSelectedInstagram(first, runtime, fx.run, fx.posts);
    try {
      await Promise.race([accepted.reached, work]);
      const { ciphertext, iv } = encrypt('synthetic-competing-winner');
      await db.owner`update meta_connections set token_ciphertext = ${ciphertext}, token_iv = ${iv},
      updated_at = clock_timestamp() where id = ${fx.connectionId}`;
      const winner = await fx.before();
      reply.release();
      await expect(work).rejects.toBeInstanceOf(InstagramLanePaused);
      expect(await fx.before()).toEqual(winner);
      expect(paths).toEqual(['/refresh_access_token']);
      expect(await db.owner`select job_id from meta_sync_target_progress`).toEqual([]);
      expect(await db.owner`select id from meta_post_insights`).toEqual([]);
    } finally {
      reply.release();
      await Promise.allSettled([work, fx.run.stop(), fx.alternate.stop()]);
      holdReply = null;
    }
  },
  15000,
);

it.runIf(enabled)(
  'commits an explicit basic-only OAuth result and preserves the canonical reconnect owner',
  async () => {
    const fx = await setup();
    await Promise.all([fx.run.stop(), fx.alternate.stop()]);
    await db.owner`delete from meta_sync_jobs where org_id = ${alpha}`;
    await db.owner`delete from meta_connections where org_id = ${alpha}`;
    await db.owner`insert into crm_settings (org_id, value) values
    (${alpha}, '{"accounts":[{"channel":"telegram","accountId":"sibling","paused":false}]}'::jsonb)`;
    const actor = { ...first, profileId: instagramQaManager };
    const redirectUri = 'http://127.0.0.1:4002/api/meta/ig/callback';
    const options = { code: 'synthetic-only', redirectUri, wasAdmin: false };
    const intent = async () => {
      const prepared = await prepareInstagramOAuth(actor, runtime, 0, false);
      const key = 'synthetic-intent-only-0123456789012345';
      const state = signInstagramOAuthIntent({ ...prepared!, redirectUri }, key)!;
      return readInstagramOAuthIntent(state, state, key)!;
    };
    try {
      const initial = await intent();
      expect(initial.incumbent).toBeNull();
      shortResult = { access_token: 'synthetic-short-only', user_id: account };
      expect(await completeInstagramOAuth(actor, runtime, initial, options)).toBeNull();
      expect(paths).toEqual(['/oauth/access_token']);
      expect(await db.owner`select id from meta_connections where org_id = ${alpha}`).toEqual([]);
      paths = [];
      shortResult.permissions = ['instagram_business_basic'];
      boundary.beforeAccept = async () => {
        boundary.manage = false;
      };
      expect(await completeInstagramOAuth(actor, runtime, initial, options)).toBeNull();
      expect(paths).toEqual([]);
      boundary.manage = true;
      boundary.beforeAccept = async () => {
        if (paths.length === 1) boundary.manage = false;
      };
      expect(await completeInstagramOAuth(actor, runtime, initial, options)).toBeNull();
      expect(paths).toEqual(['/oauth/access_token']);
      expect(await db.owner`select id from meta_sync_jobs where org_id = ${alpha}`).toEqual([]);
      expect(await db.owner`select id from meta_connections where org_id = ${alpha}`).toEqual([]);
      paths = [];
      boundary.beforeAccept = null;
      boundary.manage = true;
      expect(await completeInstagramOAuth(actor, runtime, initial, options)).toMatchObject({
        account,
      });
      expect(paths).toEqual(['/oauth/access_token', '/access_token']);
      const [connection] =
        await db.owner`select id, connected_by from meta_connections where org_id = ${alpha}`;
      const [asset] = await db.owner`select id, enabled from meta_assets where org_id = ${alpha}`;
      expect(connection.connected_by).toBe(instagramQaManager);
      const [access] = await db.owner`select
        has_column_privilege('authenticated', 'meta_assets', 'meta', 'SELECT') as authenticated,
        has_column_privilege('anon', 'meta_assets', 'meta', 'SELECT') as anonymous`;
      expect(access).toEqual({ authenticated: false, anonymous: false });
      expect(await db.owner`select kind from meta_sync_jobs where org_id = ${alpha}`).toEqual([
        { kind: 'posts' },
      ]);
      const [settings] = await db.owner`select value from crm_settings where org_id = ${alpha}`;
      expect(settings.value.accounts.map((item: { channel: string }) => item.channel)).toEqual([
        'telegram',
        'instagram',
      ]);
      const reconnect = await intent();
      expect(reconnect.incumbent).not.toBeNull();
      expect(await completeInstagramOAuth(actor, runtime, reconnect, options)).toMatchObject({
        account,
      });
      expect(
        await db.owner`select id, connected_by from meta_connections where org_id = ${alpha}`,
      ).toEqual([connection]);
      expect(await db.owner`select id, enabled from meta_assets where org_id = ${alpha}`).toEqual([
        asset,
      ]);
      expect(await db.owner`select id from meta_connections where org_id = ${beta}`).toEqual([]);
      const betaActor = { ...actor, tenantId: beta };
      const betaPrepared = await prepareInstagramOAuth(betaActor, runtime, 0, false);
      const betaIntent = { ...initial, ...betaPrepared! };
      paths = [];
      expect(await completeInstagramOAuth(betaActor, runtime, betaIntent, options)).toBeNull();
      expect(paths).toEqual(['/oauth/access_token']);
      expect(await db.owner`select id from meta_connections where org_id = ${beta}`).toEqual([]);
      shortResult.user_id = betaIntent.account;
      paths = [];
      expect(await completeInstagramOAuth(betaActor, runtime, betaIntent, options)).toMatchObject({
        account: '17841400000000002',
      });
      expect(paths).toEqual(['/oauth/access_token', '/access_token']);
      expect(
        await db.owner`select id, connected_by from meta_connections where org_id = ${alpha}`,
      ).toEqual([connection]);
    } finally {
      boundary.beforeAccept = null;
      boundary.manage = true;
      await db.owner`delete from crm_settings where org_id = ${alpha}`;
    }
  },
  15000,
);

it.runIf(enabled)(
  'defers a proven zero-send across job kinds and resumes after the bounded wait',
  async () => {
    const fx = await setup();
    const before = await fx.before();
    try {
      boundary.zeroSend = true;
      await expect(
        refreshSelectedInstagram(first, runtime, fx.run, fx.posts),
      ).rejects.toBeInstanceOf(InstagramRefreshDeferred);
      expect(await fx.metadata()).toMatchObject({
        [instagramRefreshRetryKey]: { attempts: 1, revision: 0 },
      });
      expect(await fx.metadata()).not.toHaveProperty(instagramRefreshClaimKey);
      expect(await fx.before()).toEqual(before);
      expect(paths).toEqual([]);
      boundary.zeroSend = false;
      await expect(
        refreshSelectedInstagram(second, runtime, fx.alternate, fx.messages),
      ).rejects.toBeInstanceOf(InstagramLanePaused);
      expect(paths).toEqual([]);
      const policy = { mode: 'qualified', enabled: true, revision: 0 } as const;
      expect(
        selectMetaSyncTargets(
          policy,
          [{ ...fx.posts.asset, meta: await fx.metadata() }],
          [fx.posts.connection],
          [],
          new Date(),
        ),
      ).toEqual([]);
      await db.owner`update meta_assets set meta = jsonb_set(meta, ${[instagramRefreshRetryKey, 'until']}, '0')
      where id = ${fx.posts.asset.id}`;
      await refreshSelectedInstagram(second, runtime, fx.alternate, fx.messages);
      expect(paths).toEqual(['/refresh_access_token']);
      expect(await fx.metadata()).not.toHaveProperty(instagramRefreshRetryKey);
    } finally {
      boundary.zeroSend = false;
      await Promise.all([fx.run.stop(), fx.alternate.stop()]);
    }
  },
  15000,
);

it.runIf(enabled)(
  'rechecks the manual actor after refresh at the poll sender and accepting writer',
  async () => {
    const fx = await setup();
    const manual = { ...first, profileId: instagramQaManager };
    try {
      const fresh = await refreshSelectedInstagram(manual, runtime, fx.run, fx.posts);
      const scope = {
        runtime,
        policy: { mode: 'qualified', enabled: true, revision: 0 } as const,
        connections: new Map([[fresh.connection.id, fresh.connection]]),
      };
      const lane = instagramSyncLane(
        manual,
        fx.run,
        scope,
        fresh.asset,
        'instagram_business_basic',
      )!;
      const write = vi.fn(async () => true);
      const poll = () => lane.fetchImpl('https://fixture.invalid/synthetic-poll');
      boundary.beforeAccept = async () => {
        boundary.manage = false;
      };
      await expect(poll()).rejects.toThrow('unavailable');
      expect(paths).toEqual(['/refresh_access_token']);
      await expect(lane.withOwnership(write)).rejects.toBeInstanceOf(InstagramLanePaused);
      expect(write).not.toHaveBeenCalled();
      expect(await fx.metadata()).not.toHaveProperty(instagramRefreshRetryKey);

      boundary.beforeAccept = null;
      boundary.manage = true;
      expect((await poll()).ok).toBe(true);
      boundary.manage = false;
      await expect(lane.withOwnership(write)).rejects.toBeInstanceOf(InstagramLanePaused);
      expect(write).not.toHaveBeenCalled();
      const scheduled = instagramSyncLane(
        second,
        fx.alternate,
        scope,
        fresh.asset,
        'instagram_business_manage_messages',
      )!;
      expect(
        (await scheduled.fetchImpl('https://fixture.invalid/synthetic-scheduled-poll')).ok,
      ).toBe(true);
      await expect(scheduled.withOwnership(write)).resolves.toBe(true);
      expect(paths).toEqual([
        '/refresh_access_token',
        '/synthetic-poll',
        '/synthetic-scheduled-poll',
      ]);
    } finally {
      boundary.beforeAccept = null;
      boundary.manage = true;
      await Promise.all([fx.run.stop(), fx.alternate.stop()]);
    }
  },
  15000,
);
