import type { RequestHandler } from '@sveltejs/kit';
import { redirect } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import { getCoreCtx } from '$server/auth/core-ctx';
import { requireOrgCapability } from '$server/services/rbac.service';
import { verifyOAuthState } from '$server/services/meta/oauth-state';
import {
  createIgConnectionFromOAuth,
  enqueueInitialSyncJobs,
} from '$server/services/meta/meta-connections.service';
import { hubBaseUrl } from '$server/config/urls';
import {
  guardInstagramResponse,
  instagramRequestPolicy,
} from '$server/services/meta/instagram-request';
import { readInstagramOAuthIntent } from '$server/services/meta/instagram-oauth-intent';
import {
  completeInstagramOAuth,
  instagramOAuthTargetCurrent,
  instagramQaRedirectUri,
} from '$server/services/meta/instagram-qualified-oauth';

const STATE_COOKIE = 'meta_ig_oauth_state';

/**
 * GET /api/meta/ig/callback — the only redirect URI registered on the
 * Instagram App's own product config (spec 2026-07-05-instagram-login-integration §4).
 *
 * Never logs the exchanged token; redirect targets carry only a `reason`
 * code, never Graph/Instagram error text or any token material. Same
 * `enqueueInitialSyncJobs` reuse as the FLB callback: jobs are
 * (orgId, kind)-scoped, not connection-scoped, so a `posts` job already
 * covers this connection's media once `runJob` picks it up (see
 * meta-sync.service.ts's connection-by-kind selection).
 */
export const GET: RequestHandler = async ({ locals, url, cookies, platform, setHeaders }) => {
  const clearStateCookie = () => cookies.delete(STATE_COOKIE, { path: '/' });

  if (url.searchParams.get('error')) {
    clearStateCookie();
    throw redirect(303, '/socials/settings?connected=0&reason=denied');
  }

  const code = url.searchParams.get('code');
  const stateParam = url.searchParams.get('state');
  const cookieState = cookies.get(STATE_COOKIE);
  clearStateCookie();
  const ctx = await getCoreCtx(locals);
  if (ctx) {
    const { runtime, policy } = await instagramRequestPolicy(ctx, platform);
    if (policy.mode !== 'legacy') {
      setHeaders({ 'cache-control': 'private, no-store' });
      await requireOrgCapability(locals, 'ads', 'manage');
      const intent = readInstagramOAuthIntent(
        stateParam,
        cookieState,
        env.HUB_INSTAGRAM_INTENT_SECRET ?? '',
      );
      if (
        !code ||
        !intent ||
        !runtime ||
        policy.mode !== 'qualified' ||
        !policy.enabled ||
        policy.revision !== intent.revision ||
        intent.orgId !== ctx.tenantId ||
        intent.viewer !== ctx.profileId
      )
        throw redirect(303, '/socials/settings?connected=0&reason=unavailable');
      const redirectUri = instagramQaRedirectUri(url);
      if (!redirectUri || redirectUri !== intent.redirectUri)
        throw redirect(303, '/socials/settings?connected=0&reason=unavailable');
      const wasAdmin = locals.user?.role === 'admin';
      const completed = await completeInstagramOAuth(ctx, runtime, intent, {
        code,
        wasAdmin,
        redirectUri,
      }).catch(() => null);
      if (!completed) throw redirect(303, '/socials/settings?connected=0&reason=unavailable');
      guardInstagramResponse(
        ctx,
        platform,
        runtime,
        policy.revision,
        (tx) => instagramOAuthTargetCurrent(tx, ctx, completed, wasAdmin),
        true,
        true,
      );

      throw redirect(303, '/socials/settings?connected=1');
    }
  }

  const verified = verifyOAuthState(stateParam, cookieState);

  if (!verified.ok) {
    throw redirect(303, `/socials/settings?connected=0&reason=state_${verified.reason}`);
  }
  if (!code) {
    throw redirect(303, '/socials/settings?connected=0&reason=missing_code');
  }

  if (!ctx || ctx.tenantId !== verified.payload.org) {
    throw redirect(303, '/socials/settings?connected=0&reason=org_mismatch');
  }
  await requireOrgCapability(locals, 'ads', 'manage');
  try {
    const redirectUri = `${hubBaseUrl()}/api/meta/ig/callback`;
    const result = await createIgConnectionFromOAuth(ctx, {
      code,
      redirectUri,
      connectedBy: locals.user?.supabaseId ?? locals.user?.id ?? '',
    });

    if (!result.ok) {
      console.error('[meta-ig-callback] token exchange failed:', result.error);
      throw redirect(303, '/socials/settings?connected=0&reason=exchange_failed');
    }
    console.info(`[meta-ig-callback] org=${ctx.tenantId} connection=${result.connectionId}`);

    await enqueueInitialSyncJobs(ctx);
    throw redirect(303, '/socials/settings?connected=1');
  } catch (err) {
    if (err && typeof err === 'object' && 'status' in err && 'location' in err) throw err; // rethrow SvelteKit redirect
    console.error('[meta-ig-callback] unexpected failure:', err);
    throw redirect(303, '/socials/settings?connected=0&reason=server_error');
  }
};
