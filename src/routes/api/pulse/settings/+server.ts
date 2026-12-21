import type { RequestHandler } from './$types';
import { json } from '@sveltejs/kit';
import { z } from 'zod';
import { requireCoreCtx } from '$server/auth/core-ctx';
import { requireOrgCapability } from '$server/services/rbac.service';
import { parseBody } from '$server/api/validate';
import { getSettings, saveSettings } from '$server/services/pulse.service';
import { resolveOrgPluginState } from '$server/services/plugin-org.service';
import { offChannels } from '$lib/plugins/channel-plugin';
import { pluginDisabledResponse } from '$lib/server/plugin-route-access';

// auto_approve is scaffold-only in slice 1 (graduation ramp is slice 2) — not accepted here.
const patchSchema = z.object({
  enabled: z.boolean().optional(),
  briefingTime: z.string().optional(),
  locale: z.string().optional(),
  channels: z.array(z.string()).optional(),
  watch: z.object({ email: z.boolean(), whatsapp: z.boolean(), calendar: z.boolean() }).optional(),
});

/** GET /api/pulse/settings — the caller org's Pulse settings row. */
export const GET: RequestHandler = async ({ locals }) => {
  await requireOrgCapability(locals, 'pulse', 'view');
  const ctx = await requireCoreCtx(locals);
  return json(await getSettings(ctx));
};

/** POST /api/pulse/settings — patch Pulse settings (enable, briefing time, locale, channels, watch). */
export const POST: RequestHandler = async ({ locals, request }) => {
  await requireOrgCapability(locals, 'pulse', 'edit');
  const ctx = await requireCoreCtx(locals);
  const patch = await parseBody(request, patchSchema);
  const before =
    patch.enabled === true || patch.channels || patch.watch ? await getSettings(ctx) : undefined;
  if (before) {
    const channels = patch.channels ?? before.channels;
    const watch = patch.watch ?? before.watch;
    const enable = patch.enabled === true && !before.enabled;
    const newlyArmed = enable
      ? [...channels]
      : channels.filter((channel) => !before.channels.includes(channel));
    if (watch.whatsapp && (enable || !before.watch.whatsapp)) newlyArmed.push('whatsapp');
    if (newlyArmed.length) {
      const { off } = await resolveOrgPluginState(ctx);
      if (offChannels(off).some((channel) => newlyArmed.includes(channel)))
        return pluginDisabledResponse();
    }
  }
  const saved = before ? await saveSettings(ctx, patch, before) : await saveSettings(ctx, patch);
  if (saved === false) return json({ code: 'pulse_settings_changed' }, { status: 409 });
  return json({ ok: true });
};
