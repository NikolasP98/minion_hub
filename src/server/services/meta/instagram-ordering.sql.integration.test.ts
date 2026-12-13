import { randomUUID } from 'node:crypto';
import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { drizzle } from 'drizzle-orm/postgres-js';
import { sql } from 'drizzle-orm';
import * as schema from '@minion-stack/db/pg';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { validateQaDatabaseUrl } from '../../../../scripts/qa/qa-database-guard';
import { resolveInstagramRelayOrganization } from './attribution.service';
import { writeInstagramResponse } from './instagram-node-writer';
import { submitInstagramRequest } from './instagram-provider-transport';
import {
  handoffInstagram,
  readInstagramPolicy,
  updateInstagramPreference,
  type InstagramRuntime,
} from './instagram-policy.service';

const url =
  process.env.HUB_INSTAGRAM_TEST_DB_URL ??
  (process.env.REQUIRE_QA_NATIVE_POSTGRES === '1' ? process.env.HUB_TEST_DB_URL : undefined);
const alphaId = randomUUID();
const betaId = randomUUID();
const artifacts = { hub: 'writer-integration-test', worker: 'sender-integration-test' };
const runtime: InstagramRuntime = {
  cohort: new Set([alphaId, betaId]),
  hubArtifact: artifacts.hub,
  workerArtifact: artifacts.worker,
  localArtifact: artifacts.hub,
  role: 'hub',
};

function barrier() {
  let release!: () => void;
  const reached = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { reached, release };
}

async function serve(handler: RequestListener) {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  return {
    origin,
    close() {
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe.skipIf(!url)('Instagram revision and accepting transports', () => {
  const client = url ? postgres(validateQaDatabaseUrl(url, { allowPort: true }).toString()) : null;
  const ctx = { db: drizzle(client!, { schema }), tenantId: alphaId };
  const beta = { ...ctx, tenantId: betaId };
  const admission = { orgId: alphaId, revision: 0 };
  const current = (accept: () => boolean) =>
    handoffInstagram(ctx, runtime, admission, async () => true, accept);

  beforeAll(async () => {
    await client!`insert into public.hub_instagram_preferences
      (org_id, receipt_id, hub_artifact, worker_artifact, qualified_until) values
      (${alphaId}, 'writer-integration-alpha', ${artifacts.hub}, ${artifacts.worker}, now() + interval '1 hour'),
      (${betaId}, 'writer-integration-beta', ${artifacts.hub}, ${artifacts.worker}, now() + interval '1 hour')`;
  });
  beforeEach(async () => {
    await client!`update public.hub_instagram_preferences set enabled = true, revision = 0
      where org_id in (${alphaId}, ${betaId})`;
  });
  afterAll(async () => {
    try {
      await client!`delete from public.hub_instagram_preferences where org_id in (${alphaId}, ${betaId})`;
    } finally {
      await client?.end();
    }
  });

  it('checks current binding for an Off projection without admitting provider effects', async () => {
    const saved = await updateInstagramPreference(ctx, runtime, 0, false);
    expect(saved).toEqual({ status: 'changed', revision: 1 });
    let accepted = 0;
    const accept = () => (++accepted, true);
    expect(
      await handoffInstagram(
        ctx,
        runtime,
        { orgId: alphaId, revision: 1 },
        async () => true,
        accept,
      ),
    ).toBe(false);
    const off = { orgId: alphaId, revision: 1, enabled: false };
    expect(await handoffInstagram(ctx, runtime, off, async () => false, accept)).toBe(false);
    expect(await handoffInstagram(ctx, runtime, off, async () => true, accept)).toBe(true);
    await updateInstagramPreference(ctx, runtime, 1, true);
    expect(await handoffInstagram(ctx, runtime, off, async () => true, accept)).toBe(false);
    expect(accepted).toBe(1);
  });

  it('requires the qualified receipt and keeps the two tenant revisions independent', async () => {
    expect(await readInstagramPolicy(ctx, null)).toEqual({ mode: 'unqualified' });
    expect(await readInstagramPolicy(ctx, { ...runtime, localArtifact: 'old' })).toEqual({
      mode: 'unqualified',
    });
    expect(await readInstagramPolicy({ ...ctx, tenantId: 'unadmitted' }, runtime)).toEqual({
      mode: 'legacy',
    });
    expect(await updateInstagramPreference(ctx, runtime, 0, true)).toEqual({
      status: 'unchanged',
      revision: 0,
    });
    expect(await updateInstagramPreference(ctx, runtime, 0, false)).toEqual({
      status: 'changed',
      revision: 1,
    });
    expect(await updateInstagramPreference(ctx, runtime, 0, true)).toEqual({ status: 'conflict' });
    expect(await readInstagramPolicy(beta, runtime)).toEqual({
      mode: 'qualified',
      enabled: true,
      revision: 0,
    });
    await ctx.db.transaction(async (tx) => {
      await tx.execute(sql`select set_config('role', 'app_ledger', true),
        set_config('app.current_org_id', ${alphaId}, true)`);
      const [result] = await tx.execute<{ count: number }>(sql`
        select count(*)::int as count from public.hub_instagram_preferences
          where org_id = ${betaId}`);
      expect(result?.count).toBe(0);
    });
  }, 15_000);

  it('refuses an ambiguous relay when any matching recipient is in the cohort', async () => {
    const legacy = randomUUID();
    const configuredOnly = randomUUID();
    const legacyConnection = randomUUID();
    const alphaConnection = randomUUID();
    const configuredConnection = randomUUID();
    const duplicate = randomUUID();
    const legacyRecipient = randomUUID();
    const configuredRecipient = randomUUID();
    await ctx.db.transaction(async (tx) => {
      await tx.execute(sql`
        insert into meta_connections (id, org_id, kind) values
          (${legacyConnection}, ${legacy}, 'ig_login'),
          (${alphaConnection}, ${alphaId}, 'ig_login'),
          (${configuredConnection}, ${configuredOnly}, 'ig_login');
      `);
      await tx.execute(sql`
        insert into meta_assets (org_id, connection_id, kind, external_id) values
          (${legacy}, ${legacyConnection}, 'ig', ${duplicate}),
          (${alphaId}, ${alphaConnection}, 'ig', ${duplicate}),
          (${legacy}, ${legacyConnection}, 'ig', ${legacyRecipient}),
          (${configuredOnly}, ${configuredConnection}, 'ig', ${configuredRecipient});
      `);
      expect(await resolveInstagramRelayOrganization(tx, duplicate, [])).toBeNull();
      expect(
        await resolveInstagramRelayOrganization(tx, configuredRecipient, [configuredOnly]),
      ).toBeNull();
      expect(await resolveInstagramRelayOrganization(tx, legacyRecipient, [alphaId, betaId])).toBe(
        legacy,
      );
      await tx.execute(sql`
        delete from meta_connections where id in (${legacyConnection}, ${alphaConnection}, ${configuredConnection});
      `);
    });
  });

  it('suppresses a prepared HTTP response if Off wins before transport acceptance', async () => {
    const prepared = barrier();
    const offCommitted = barrier();
    const app = await serve((_request, output) => {
      void writeInstagramResponse(
        new Response('instagram-marker', {
          headers: { 'x-instagram-marker': 'synthetic' },
        }),
        output,
        async (accept) => {
          prepared.release();
          await offCommitted.reached;
          return current(accept);
        },
      );
    });
    try {
      const pending = fetch(app.origin);
      await prepared.reached;
      expect(await updateInstagramPreference(ctx, runtime, 0, false)).toMatchObject({
        status: 'changed',
      });
      offCommitted.release();
      const response = await pending;
      expect(response.status).toBe(404);
      expect(response.headers.has('x-instagram-marker')).toBe(false);
      expect(await response.text()).toBe('');
    } finally {
      offCommitted.release();
      await app.close();
    }
  });

  it('closes an already started HTTP stream before accepting its next segment', async () => {
    const aborted = barrier();
    const firstSegmentCommitted = barrier();
    let source!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        source = controller;
        controller.enqueue(new TextEncoder().encode('prior-accepted-segment'));
      },
      cancel() {
        aborted.release();
      },
    });
    const app = await serve((_request, output) => {
      void writeInstagramResponse(new Response(stream), output, async (accept) => {
        const accepted = await current(accept);
        if (accepted && output.headersSent) firstSegmentCommitted.release();
        return accepted;
      });
    });
    try {
      const response = await fetch(app.origin);
      const reader = response.body!.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toBe('prior-accepted-segment');
      await firstSegmentCommitted.reached;
      expect(await updateInstagramPreference(ctx, runtime, 0, false)).toMatchObject({
        status: 'changed',
      });
      source.enqueue(new TextEncoder().encode('late-marker'));
      await expect(reader.read()).rejects.toThrow();
      await aborted.reached;
    } finally {
      await app.close();
    }
  });

  it('does not transmit an old request after Off or after Off followed by On', async () => {
    const prepared = barrier();
    const changed = barrier();
    let calls = 0;
    const provider = await serve((_request, output) => {
      calls++;
      output.end('provider');
    });
    try {
      const pending = submitInstagramRequest(provider.origin, {}, async (accept) => {
        prepared.release();
        await changed.reached;
        return current(accept);
      });
      const result = expect(pending).rejects.toThrow('Instagram request unavailable');
      await prepared.reached;
      expect(await updateInstagramPreference(ctx, runtime, 0, false)).toMatchObject({
        status: 'changed',
      });
      changed.release();
      await result;
      expect(await updateInstagramPreference(ctx, runtime, 1, true)).toMatchObject({
        status: 'changed',
      });
      await expect(submitInstagramRequest(provider.origin, {}, current)).rejects.toThrow(
        'unavailable',
      );
      expect(calls).toBe(0);
    } finally {
      changed.release();
      await provider.close();
    }
  });

  it('allows a provider request handed off before Off but refuses its successor', async () => {
    const received = barrier();
    const handoffCommitted = barrier();
    const complete = barrier();
    let calls = 0;
    const provider = await serve((_request, output) => {
      calls++;
      received.release();
      void complete.reached.then(() => output.end('old-result'));
    });
    try {
      const pending = submitInstagramRequest(provider.origin, {}, async (accept) => {
        try {
          return await current(accept);
        } finally {
          handoffCommitted.release();
        }
      });
      await Promise.race([
        Promise.all([received.reached, handoffCommitted.reached]),
        pending.then(() => {
          throw new Error('The provider completed before the test released it');
        }),
      ]);
      expect(await updateInstagramPreference(ctx, runtime, 0, false)).toMatchObject({
        status: 'changed',
      });
      complete.release();
      expect(await (await pending).text()).toBe('old-result');
      await expect(submitInstagramRequest(provider.origin, {}, current)).rejects.toThrow(
        'unavailable',
      );
      expect(calls).toBe(1);
    } finally {
      complete.release();
      await provider.close();
    }
  });
});
