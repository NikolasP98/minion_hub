import type { RequestHandler } from '@sveltejs/kit';
import { json } from '@sveltejs/kit';
import { requireAuth } from '$server/auth/authorize';
import { getCoreCtx } from '$server/auth/core-ctx';
import { currentBuildChannel } from '$server/gateway-channel';
import { resolveWhatsAppPageTarget } from '$server/services/whatsapp-page.service';

const privateRead = { headers: { 'cache-control': 'private, no-store' } };

/** An authenticated tab may recheck the persisted switch without Settings access. */
export const GET: RequestHandler = async ({ locals, url }) => {
  requireAuth(locals);
  const ctx = await getCoreCtx(locals);
  const buildChannel = url.searchParams.get('buildChannel');
  const gatewayId = url.searchParams.get('gatewayId');
  const orgId = url.searchParams.get('orgId');
  const changed = () => json({ code: 'switch_scope_changed' }, { ...privateRead, status: 409 });
  if (buildChannel !== null && buildChannel !== currentBuildChannel()) return changed();
  if (orgId !== null && orgId !== ctx?.tenantId) return changed();
  const target = ctx ? await resolveWhatsAppPageTarget(ctx) : null;
  if (gatewayId !== null && gatewayId !== (target?.gateway?.id ?? '')) return changed();
  return json({ enabled: target?.status !== 'plugin_disabled' }, privateRead);
};
