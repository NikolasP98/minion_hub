import { redirect, type RequestHandler } from '@sveltejs/kit';
import { supabaseServer, supabaseAdmin } from '$server/supabase';
import { syncGoogleLogin } from '$server/auth/identity-sync';
import { normalizeLoginRedirect } from '$lib/utils/login-redirect';

export const GET: RequestHandler = async (event) => {
  const code = event.url.searchParams.get('code');
  // The login page keeps the page that sent the person to sign in (e.g. an MCP approval
  // request) in a short-lived cookie: the provider round trip drops query strings.
  const kept = normalizeLoginRedirect(event.cookies.get('login_next') ?? null, event.url.origin);
  event.cookies.delete('login_next', { path: '/auth/callback' });
  const next =
    kept ?? normalizeLoginRedirect(event.url.searchParams.get('next'), event.url.origin) ?? '/home';
  if (!code) throw redirect(303, '/login?error=missing_code');

  const supabase = supabaseServer(event, 'oauth-callback');
  const { data, error } = await supabase.auth.exchangeCodeForSession(code);
  if (error || !data.session || !data.user) throw redirect(303, '/login?error=exchange_failed');

  if (data.user.identities?.some((identity) => identity.provider === 'google')) {
    await syncGoogleLogin(supabaseAdmin(), { ...data.user, email: data.user.email ?? null });
  }

  throw redirect(303, next);
};
