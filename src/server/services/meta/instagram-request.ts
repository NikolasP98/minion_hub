import { version } from '$app/environment';
import { env } from '$env/dynamic/private';
import { sql } from 'drizzle-orm';
import type { CoreCtx } from '$server/auth/core-ctx';
import {
  currentEffectiveAuthority,
  runWithEffectiveAuthority,
} from '$server/auth/effective-authority';
import { isLoopbackRequestUrl } from '$server/dev-backend';
import { writeInstagramResponse } from './instagram-node-writer';
import {
  handoffInstagram,
  readInstagramPolicy,
  type InstagramRuntime,
} from './instagram-policy.service';
import type { CoreTx } from '$server/db/with-org-core';
import { submitInstagramRequest } from './instagram-provider-transport';
import { resolveFreshOperatorCapabilitiesForWriteInTransaction } from '../rbac.service';

export function instagramWriterRuntime(
  platform: App.Platform | undefined,
): InstagramRuntime | null {
  // TODO(handoff): Keep enrollment closed until the worker, shared surfaces and Gateway exclusion receipts qualify; see the Spec 202 implementation handoff proposal.
  const cohort = new Set((env.HUB_INSTAGRAM_QA_COHORT ?? '').split(',').filter(Boolean));
  const hubArtifact = env.HUB_INSTAGRAM_QA_HUB_ARTIFACT;
  const workerArtifact = env.HUB_INSTAGRAM_QA_WORKER_ARTIFACT;
  if (!platform?.instagramWriter || !hubArtifact || !workerArtifact) {
    return null;
  }
  if (!/^[0-9a-f]{40}$/.test(hubArtifact) || !/^[0-9a-f]{40}$/.test(workerArtifact)) return null;
  try {
    const auth = new URL(env.PUBLIC_SUPABASE_URL ?? process.env.PUBLIC_SUPABASE_URL ?? '');
    const db = new URL(env.SUPABASE_DB_URL ?? '');
    if (
      !isLoopbackRequestUrl(auth) ||
      !isLoopbackRequestUrl(db) ||
      auth.port === '54421' ||
      db.port === '54422'
    ) {
      return null;
    }
  } catch {
    return null;
  }
  return { cohort, hubArtifact, workerArtifact, localArtifact: version, role: 'hub' };
}

export async function instagramRequestPolicy(ctx: CoreCtx, platform: App.Platform | undefined) {
  const runtime = instagramWriterRuntime(platform);
  return { runtime, policy: await readInstagramPolicy(ctx, runtime) };
}

export async function instagramShellState(ctx: CoreCtx | null, platform: App.Platform | undefined) {
  if (!ctx) return null;
  const { policy } = await instagramRequestPolicy(ctx, platform);
  if (policy.mode === 'legacy') return null;
  return policy.mode === 'qualified'
    ? { enabled: policy.enabled, revision: String(policy.revision) }
    : { enabled: false, revision: 'unavailable' };
}

export function instagramWorkerRuntime(
  platform: App.Platform | undefined,
): InstagramRuntime | null {
  const runtime = instagramWriterRuntime(platform);
  return runtime && { ...runtime, role: 'worker' };
}

export function loopbackMetaFetch(): typeof fetch {
  return (input, init) => {
    const target = new URL(input instanceof Request ? input.url : input.toString());
    const fixture = new URL(env.HUB_INSTAGRAM_QA_PROVIDER_ORIGIN ?? '');
    if (fixture.protocol !== 'http:' || fixture.host !== '127.0.0.1:5297') {
      throw new Error('Meta provider fixture unavailable');
    }
    fixture.pathname = target.pathname;
    fixture.search = target.search;
    return fetch(fixture, { ...init, redirect: 'error' });
  };
}

export async function readInstagramProjection(
  ctx: CoreCtx,
  platform: App.Platform | undefined,
  setHeaders: (headers: Record<string, string>) => void,
  bindingCurrent?: (tx: CoreTx) => Promise<boolean>,
) {
  const { runtime, policy } = await instagramRequestPolicy(ctx, platform);
  if (policy.mode === 'legacy') return undefined;
  setHeaders({ 'cache-control': 'private, no-store' });
  if (policy.mode === 'qualified') {
    if (policy.enabled || bindingCurrent)
      guardInstagramResponse(
        ctx,
        platform,
        runtime,
        policy.revision,
        bindingCurrent,
        policy.enabled,
      );
    return policy.enabled
      ? { includeInstagram: true as const, revision: policy.revision }
      : { includeInstagram: false as const, revision: policy.revision };
  }
  return { includeInstagram: false as const, revision: 'unavailable' as const };
}

/** Read and lock the authenticated member's current grants in the handoff transaction. */
export async function readInstagramResponseViewer(tx: CoreTx, ctx: CoreCtx, wasAdmin: boolean) {
  const { tenantId, profileId } = ctx;
  if (!profileId) throw new Error('Instagram response has no authenticated viewer');
  const { capabilities } = await resolveFreshOperatorCapabilitiesForWriteInTransaction(
    tx,
    tenantId,
    profileId,
  );
  if (wasAdmin && !currentEffectiveAuthority(tenantId, profileId)) {
    // The authority bridge already holds this profile row.
    const [profile] = await tx.execute<{ role: string }>(
      sql`select role from profiles where id = ${profileId}::uuid`,
    );
    if (profile?.role === 'admin') return null;
  }
  return capabilities;
}

export function guardInstagramResponse(
  ctx: CoreCtx,
  platform: App.Platform | undefined,
  runtime: InstagramRuntime | null,
  revision: number,
  bindingCurrent: (tx: CoreTx) => Promise<boolean> = async () => true,
  enabled = true,
  clearOAuthCookieOnFailure = false,
): void {
  const writer = platform?.instagramWriter;
  if (!writer) throw new Error('Instagram writer unavailable');
  const authority = ctx.profileId && currentEffectiveAuthority(ctx.tenantId, ctx.profileId);
  writer.write = (response) =>
    writeInstagramResponse(
      response,
      writer.output,
      (accept) =>
        runWithEffectiveAuthority(authority || undefined, () =>
          handoffInstagram(
            ctx,
            runtime,
            { orgId: ctx.tenantId, revision, enabled },
            bindingCurrent,
            accept,
          ),
        ),
      clearOAuthCookieOnFailure,
    );
}

export function qualifiedInstagramFetch(
  ctx: CoreCtx,
  runtime: InstagramRuntime,
  revision: number,
  bindingCurrent: (tx: CoreTx) => Promise<boolean>,
  enabled = true,
  lifecycle?: {
    beforeHandoff: () => Promise<boolean>;
    accept: (write: () => boolean) => boolean;
  },
): typeof fetch {
  return (input, init) => {
    // Qualified requests in this slice stay inside the disposable provider fixture.
    const target = new URL(input instanceof Request ? input.url : input.toString());
    const fixture = new URL(env.HUB_INSTAGRAM_QA_PROVIDER_ORIGIN ?? '');
    if (fixture.protocol !== 'http:' || fixture.hostname !== '127.0.0.1') {
      throw new Error('Instagram provider fixture unavailable');
    }
    fixture.pathname = target.pathname;
    fixture.search = target.search;
    const headers = new Headers(init?.headers);
    headers.set('x-minion-fixture-upstream', target.hostname);
    return submitInstagramRequest(fixture, { ...init, headers }, async (accept) => {
      if (lifecycle && !(await lifecycle.beforeHandoff())) return false;
      return handoffInstagram(
        ctx,
        runtime,
        { orgId: ctx.tenantId, revision, enabled },
        bindingCurrent,
        () => (lifecycle ? lifecycle.accept(accept) : accept()),
      );
    });
  };
}
