import type { PageServerLoad } from './$types';
import { requireGoogleWorkspace } from '$server/services/google-workspace-policy';
import { error } from '@sveltejs/kit';

export const load: PageServerLoad = () => {
  requireGoogleWorkspace('gmail');
  // This legacy route has no verified reconnect implementation.
  error(503, 'Gmail is unavailable.');
};
