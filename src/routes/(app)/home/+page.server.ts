import type { PageServerLoad } from './$types';
import { redirect } from '@sveltejs/kit';
import type { WorkspaceAvailability } from '$lib/services/workspace-availability';
import { listOpenedIds } from '$server/services/email-opens.service';
import { googleWorkspaceAvailability } from '$server/services/google-workspace-policy';

// Phase 2B PR-2: server load returns identity only. The feed is fetched
// client-side via `getFeedToday()` once the WS connection is up. Server
// loads cannot open per-request WS connections to the gateway; the
// canonical hub pattern (see `src/lib/services/prompt-sections-rpc.ts`)
// is client-side `sendRequest(...)` after mount.

export interface MyAgentIdentity {
  userName: string;
  greeting: string;
  /** Gmail message ids the user has opened in the hub (cross-device open state). */
  openedIds: string[];
  workspace: WorkspaceAvailability;
}

export const load: PageServerLoad = async ({ locals, depends }) => {
  if (!locals.user) throw redirect(302, '/login');
  // The browser screen cache refreshes a shown copy through this key (hub load speed F2).
  depends('home:identity');

  const userName = locals.user.displayName ?? locals.user.email.split('@')[0];
  // Greeting uses the first name only (e.g. "Nikolas", not "Nikolas Sarria").
  const firstName = userName.trim().split(/\s+/)[0] || userName;

  // Cross-device "opened" set; best-effort (a DB hiccup must not blank the page).
  const workspace = googleWorkspaceAvailability();
  const openedIds = workspace.gmail ? await listOpenedIds(locals.user.id).catch(() => []) : [];

  return {
    userName,
    greeting: `Good to see you, ${firstName}.`,
    openedIds,
    workspace,
  } satisfies MyAgentIdentity;
};
