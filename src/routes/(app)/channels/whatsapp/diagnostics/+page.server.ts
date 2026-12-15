import type { PageServerLoad } from './$types';
import { error } from '@sveltejs/kit';
import { loadPluginControlCenter } from '$lib/server/plugin-control-center';
import { requireWhatsAppEnabled } from '$server/services/whatsapp-switch.service';

// Spec 168 FR-01: the plugin control center that /channels/whatsapp used to be.
export const load: PageServerLoad = async ({ url, locals }) => {
  // Spec 043 R8: the control-center iframe needs the shared gateway token, which orgs without `ai` do not get.
  if (locals.entitlements && !locals.entitlements.features.includes('ai')) error(404, 'Not found');
  // Spec 168 owner rule: the persisted switch, like every other WhatsApp surface.
  await requireWhatsAppEnabled(locals);
  return loadPluginControlCenter('whatsapp', locals, url.origin);
};
