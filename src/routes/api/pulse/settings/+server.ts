import type { RequestHandler } from './$types';
import { error, json } from '@sveltejs/kit';
import { z } from 'zod';
import { requireCoreCtx } from '$server/auth/core-ctx';
import { requireOrgCapability } from '$server/services/rbac.service';
import { parseBody } from '$server/api/validate';
import { whatsAppEnabledForCtx } from '$server/services/whatsapp-switch.service';
import {
  getSettings,
  hideWhatsAppPulseSettings,
  saveSettings,
} from '$server/services/pulse.service';

// auto_approve is scaffold-only in slice 1 (graduation ramp is slice 2) — not accepted here.
const patchSchema = z.object({
  enabled: z.boolean().optional(),
  briefingTime: z.string().optional(),
  locale: z.string().optional(),
  channels: z.array(z.string()).optional(),
  watch: z
    .object({ email: z.boolean(), whatsapp: z.boolean().optional(), calendar: z.boolean() })
    .optional(),
});

/** GET /api/pulse/settings — the caller org's Pulse settings row. */
export const GET: RequestHandler = async ({ locals }) => {
  await requireOrgCapability(locals, 'pulse', 'view');
  const ctx = await requireCoreCtx(locals);
  const [settings, on] = await Promise.all([getSettings(ctx), whatsAppEnabledForCtx(ctx)]);
  return json(on ? settings : hideWhatsAppPulseSettings(settings));
};

/** POST /api/pulse/settings — patch Pulse settings (enable, briefing time, locale, channels, watch). */
export const POST: RequestHandler = async ({ locals, request }) => {
  await requireOrgCapability(locals, 'pulse', 'edit');
  const ctx = await requireCoreCtx(locals);
  const patch = await parseBody(request, patchSchema);
  const { channels, watch, ...rest } = patch;
  const on = await whatsAppEnabledForCtx(ctx);
  if (!on && (channels?.includes('whatsapp') || watch?.whatsapp !== undefined))
    error(404, 'Channel not found');
  const current = await getSettings(ctx);
  await saveSettings(ctx, {
    ...rest,
    ...(channels && {
      channels: on ? channels : [...channels, ...current.channels.filter((c) => c === 'whatsapp')],
    }),
    ...(watch && { watch: { ...watch, whatsapp: watch.whatsapp ?? current.watch.whatsapp } }),
  });
  return json({ ok: true });
};
