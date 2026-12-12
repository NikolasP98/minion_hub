import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { drizzle } from 'drizzle-orm/postgres-js';
import { sql } from 'drizzle-orm';
import * as schema from '@minion-stack/db/pg';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  INSTAGRAM_ALPHA,
  INSTAGRAM_BETA,
  seedInstagramPreferences,
} from '../../../../scripts/qa/seed/instagram-preferences';
import { validateQaDatabaseUrl } from '../../../../scripts/qa/qa-database-guard';
import { writeInstagramResponse } from './instagram-node-writer';
import { submitInstagramRequest } from './instagram-provider-transport';
import {
  handoffInstagram,
  readInstagramPolicy,
  updateInstagramPreference,
  type InstagramRuntime,
} from './instagram-policy.service';

const url = process.env.HUB_INSTAGRAM_TEST_DB_URL;
const artifacts = { hub: 'writer-integration-test', worker: 'sender-integration-test' };
const runtime: InstagramRuntime = {
  cohort: new Set([INSTAGRAM_ALPHA, INSTAGRAM_BETA]),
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
  const ctx = { db: drizzle(client!, { schema }), tenantId: INSTAGRAM_ALPHA };
  const beta = { ...ctx, tenantId: INSTAGRAM_BETA };
  const admission = { orgId: INSTAGRAM_ALPHA, revision: 0 };
  const current = (accept: () => boolean) =>
    handoffInstagram(ctx, runtime, admission, async () => true, accept);

  beforeAll(async () => {
    await seedInstagramPreferences(client!, artifacts, new Date(Date.now() + 3_600_000));
  });
  beforeEach(async () => {
    await client!`update public.hub_instagram_preferences set enabled = true, revision = 0
      where org_id in (${INSTAGRAM_ALPHA}, ${INSTAGRAM_BETA})`;
  });
  afterAll(async () => {
    await client?.end();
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
        set_config('app.current_org_id', ${INSTAGRAM_ALPHA}, true)`);
      const [result] = await tx.execute<{ count: number }>(sql`
        select count(*)::int as count from public.hub_instagram_preferences
          where org_id = ${INSTAGRAM_BETA}`);
      expect(result?.count).toBe(0);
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
      void writeInstagramResponse(new Response(stream), output, current);
    });
    try {
      const response = await fetch(app.origin);
      const reader = response.body!.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toBe('prior-accepted-segment');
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
    const complete = barrier();
    let calls = 0;
    const provider = await serve((_request, output) => {
      calls++;
      received.release();
      void complete.reached.then(() => output.end('old-result'));
    });
    try {
      const pending = submitInstagramRequest(provider.origin, {}, current);
      await received.reached;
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
