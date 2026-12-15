import type { RequestHandler } from '@sveltejs/kit';
import { error, redirect } from '@sveltejs/kit';
import { dev } from '$app/environment';
import { getCoreCtx } from '$server/auth/core-ctx';
import { requireOrgCapability } from '$server/services/rbac.service';
import { requireMetaIgEnv } from '$server/services/meta/meta-connections.service';
import { signOAuthState, OAUTH_STATE_TTL_MS } from '$server/services/meta/oauth-state';
import { hubBaseUrl } from '$server/config/urls';
import { instagramRequestPolicy } from '$server/services/meta/instagram-request';

const STATE_COOKIE = 'meta_ig_oauth_state';

/**
 * GET /api/meta/ig/start — begin the "Instagram API with Instagram Login"
 * flow (spec 2026-07-05-instagram-login-integration §4). A second,
 * independent OAuth family from the FLB pair at `/api/meta/oauth/*`: its own
 * app id/secret, its own authorize host (`www.instagram.com`, not
 * `graph.facebook.com`), and a distinct state cookie name so a concurrent
 * FLB-connect + IG-connect (two tabs) can't clobber each other's state.
 */
export const GET: RequestHandler = async ({ locals, cookies, platform }) => {
  const ctx = await getCoreCtx(locals);
  if (!ctx) throw error(401, 'Authentication required');
  await requireOrgCapability(locals, 'ads', 'manage');
  const { policy } = await instagramRequestPolicy(ctx, platform);
  // TODO(handoff): Admit the explicit Instagram OAuth intent and qualified sender before exposing connect in the cohort; see the Spec 202 implementation handoff proposal.
  if (policy.mode !== 'legacy') throw error(404, 'Not found');

  const { igAppId } = requireMetaIgEnv();
  const userId = locals.user?.supabaseId ?? locals.user?.id ?? '';
  const state = signOAuthState({ org: ctx.tenantId, userId });

  cookies.set(STATE_COOKIE, state, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: !dev,
    maxAge: Math.floor(OAUTH_STATE_TTL_MS / 1000),
  });

  // Must exactly match the Valid OAuth Redirect URI registered on the
  // Instagram App's own product config — a separate registration from the
  // FLB app's redirect URI.
  const redirectUri = `${hubBaseUrl()}/api/meta/ig/callback`;
  const params = new URLSearchParams({
    client_id: igAppId,
    redirect_uri: redirectUri,
    response_type: 'code',
    // Read-only media sync + comment/DM reading — no config_id (that's FLB-only).
    // manage_comments/manage_messages both return EMPTY (200, silently filtered)
    // or 403 until the app is LIVE (published) — content-withholding is a
    // Development-mode gate, not an access-level one: a tester account's own
    // comments/DMs need Standard Access + Live mode, NOT App Review / Advanced
    // Access (that's only for accounts you don't own). Verified live 2026-07-16:
    // comments returned real content the moment the app went Live.
    scope:
      'instagram_business_basic,instagram_business_manage_comments,instagram_business_manage_messages',
    state,
  });
  throw redirect(302, `https://www.instagram.com/oauth/authorize?${params.toString()}`);
};
