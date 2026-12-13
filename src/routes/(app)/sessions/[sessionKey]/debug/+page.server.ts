import type { PageServerLoad } from './$types';
import { deriveOrigin } from '$lib/utils/event-origin';
import { requireWhatsAppEnabled } from '$server/services/whatsapp-switch.service';

export const load: PageServerLoad = async ({ locals, params, depends }) => {
  depends('app:plugins');
  if (deriveOrigin(params.sessionKey).channel === 'whatsapp') await requireWhatsAppEnabled(locals);
};
