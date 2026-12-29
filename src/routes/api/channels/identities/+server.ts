import type { RequestHandler } from '@sveltejs/kit';
import { json, error } from '@sveltejs/kit';
import { listChannelIdentitiesForPicker } from '$server/services/channel-identity.service';
import { getTenantCtx } from '$server/auth/tenant-ctx';
import { getCoreCtx } from '$server/auth/core-ctx';
import { resolveOrgPluginState } from '$server/services/plugin-org.service';
import { offChannels } from '$lib/plugins/channel-plugin';

/**
 * GET /api/channels/identities
 *
 * Org-wide list of user-linked channel identities (people who linked their
 * Telegram / WhatsApp / Discord / … account to a hub user). Powers the flow
 * editor's "Registered" destination picker — sending to a known user rather
 * than typing a raw address. Distinct from `channels.directory.list` (the
 * gateway bot's contacts) and from `/api/gateway/channel-identities` (the
 * gateway's startup fetch).
 */
export const GET: RequestHandler = async ({ locals }) => {
  const ctx = await getTenantCtx(locals);
  const core = await getCoreCtx(locals);
  if (!ctx || !core) throw error(401, 'Authentication required');

  try {
    const [rows, state] = await Promise.all([
      listChannelIdentitiesForPicker(ctx, core),
      resolveOrgPluginState(core),
    ]);
    const hidden = new Set(offChannels(state.off));
    // Label preference: channel display name → hub user's name → raw channel id.
    const identities = rows
      .filter((row) => !hidden.has(row.channel))
      .map((r) => ({
        id: r.id,
        channel: r.channel,
        to: r.channelUserId,
        displayName: r.displayName?.trim() || r.userName?.trim() || null,
        verified: r.verifiedAt != null,
      }));
    return json({ identities });
  } catch (e) {
    console.error('[GET /api/channels/identities]', e);
    return json({ error: 'channel_identities_unavailable' }, { status: 500 });
  }
};
