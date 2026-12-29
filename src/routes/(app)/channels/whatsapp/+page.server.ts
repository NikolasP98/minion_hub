import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { requireDataset } from '$server/auth/dataset-ctx';
import { currentBuildChannel } from '$server/gateway-channel';
import { resolveWhatsAppPageTarget } from '$server/services/whatsapp-page.service';

/**
 * Spec 168 FR-01: the WhatsApp page. The load resolves only the gateway of the build
 * channel and the plugin switch; accounts, list and thread come from `GET /api/messages`
 * so live refreshes reuse one path. Route access (`crm:view`) is the registry's.
 */
export const load: PageServerLoad = async ({ locals, url, depends }) => {
  depends?.('plugin-screen:whatsapp');
  const ctx = await requireDataset(locals, 'crm');
  const target = await resolveWhatsAppPageTarget(ctx);
  if (target.status === 'plugin_disabled') error(404, 'Not found');
  return {
    /** The build channel, so "no gateway" can name it (FR-01). */
    channel: currentBuildChannel(),
    gateway: target.gateway,
    selection: {
      accountId: url.searchParams.get('account'),
      chatId: url.searchParams.get('chat'),
    },
  };
};
