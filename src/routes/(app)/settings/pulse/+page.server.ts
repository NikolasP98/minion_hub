import type { PageServerLoad } from './$types';
import { error } from '@sveltejs/kit';
import { requireAuth } from '$server/auth/authorize';
import { requireDataset } from '$server/auth/dataset-ctx';
import { requireOrgCapability } from '$server/services/rbac.service';
import { getTenant } from '$server/services/tenant.service';
import { whatsAppEnabledForCtx } from '$server/services/whatsapp-switch.service';
import { getSettings, hideWhatsAppPulseSettings } from '$server/services/pulse.service';

export const load: PageServerLoad = async ({ locals, depends }) => {
  requireAuth(locals);
  const ctx = await requireDataset(locals, 'pulse');
  await requireOrgCapability(locals, 'pulse', 'view');
  // Pulse is personal-org-only (org-kind-segregation spec). A business org
  // shouldn't even learn the route exists, so 404 rather than 403 — the kind
  // is read from the server-resolved tenant id (ctx.tenantId), never a
  // client-supplied value. getTenant only reads `.tenantId` off its arg.
  const tenant = await getTenant({ tenantId: ctx.tenantId } as Parameters<typeof getTenant>[0]);
  if (tenant?.kind === 'business') throw error(404, 'Not found');
  depends('settings:pulse');
  const [settings, on] = await Promise.all([getSettings(ctx), whatsAppEnabledForCtx(ctx)]);
  return { settings: on ? settings : hideWhatsAppPulseSettings(settings) };
};
