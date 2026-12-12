import type { RequestHandler } from '@sveltejs/kit';
import { json } from '@sveltejs/kit';
import { requireTenantCtx } from '$server/auth/authorize';
import { whatsAppEnabledFor } from '$server/services/whatsapp-switch.service';

/**
 * GET — the organisation's WhatsApp switch (spec 168 owner rule). An open tab asks on
 * focus and reloads its data only when the answer differs from what it rendered with.
 */
export const GET: RequestHandler = async ({ locals }) => {
  requireTenantCtx(locals);
  return json(
    { enabled: await whatsAppEnabledFor(locals) },
    { headers: { 'cache-control': 'private, no-store' } },
  );
};
