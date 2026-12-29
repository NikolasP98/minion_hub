import type { RequestHandler } from '@sveltejs/kit';
import { json } from '@sveltejs/kit';
import { requireAuth } from '$server/auth/authorize';
import { orgPluginEntries, pluginSwitchReadFailure } from '$lib/server/org-plugin-entries';

export const GET: RequestHandler = async ({ locals }) => {
  requireAuth(locals);
  try {
    const { entries, off, orgId, gatewayId, buildChannel, error } = await orgPluginEntries(locals);
    return json({ entries, off, orgId, gatewayId, buildChannel, ...(error ? { error } : {}) });
  } catch (cause) {
    console.warn('[plugins/ui-list] switch unavailable', cause);
    return json({
      entries: [],
      off: null,
      ...pluginSwitchReadFailure(cause),
      error: 'plugin_state_unavailable',
    });
  }
};
