import type { RequestHandler } from '@sveltejs/kit';
import { json, error } from '@sveltejs/kit';
import { z } from 'zod';
import { requireNotificationRuleManager } from '$server/services/notifications/authority';
import { parseBody } from '$server/api/validate';
import { getRule, updateRule, deleteRule } from '$server/services/notif.service';
import { automationChannelsAllowed, pluginDisabledResponse } from '$lib/server/plugin-route-access';

// condition/recipients are loose JSON blobs — kept as z.unknown() per plan;
// updateRule re-validates triggerTable/dateField against its own allowlist.
const patchSchema = z.object({
  name: z.string().min(1).max(500).optional(),
  enabled: z.boolean().optional(),
  triggerTable: z.string().min(1).max(200).optional(),
  triggerEvent: z.enum(['insert', 'update', 'date_offset']).optional(),
  dateField: z.string().max(200).nullable().optional(),
  dateOffsetMins: z.coerce.number().int().nullable().optional(),
  condition: z.array(z.unknown()).optional(),
  recipients: z.array(z.unknown()).optional(),
  channel: z.enum(['whatsapp', 'telegram', 'email']).optional(),
  accountId: z.string().max(200).nullable().optional(),
  template: z.string().min(1).max(20_000).optional(),
});

export const PATCH: RequestHandler = async ({ locals, params, request }) => {
  const ctx = await requireNotificationRuleManager(locals);
  const body = await parseBody(request, patchSchema);
  const current =
    body.channel !== undefined || body.enabled === true || body.accountId !== undefined
      ? await getRule(ctx, params.id!)
      : undefined;
  if (current === null) throw error(404);
  if (current) {
    const enabling = body.enabled === true && !current.enabled;
    const moving = body.channel !== undefined && body.channel !== current.channel;
    const remainsEnabled = body.enabled ?? current.enabled;
    // An absent account dispatches through the default sender. Clearing an
    // explicit account on a still-enabled rule therefore selects another sender.
    const selectingAccount =
      body.accountId !== undefined &&
      (body.accountId || null) !== (current.accountId || null) &&
      (remainsEnabled || !!body.accountId);
    if (
      body.enabled !== false &&
      (enabling || moving || selectingAccount) &&
      !(await automationChannelsAllowed(ctx, [body.channel ?? current.channel]))
    )
      return pluginDisabledResponse();
  }
  const rule = await updateRule(ctx, params.id!, body, current);
  if (!rule) throw error(current ? 409 : 404);
  return json(rule);
};

export const DELETE: RequestHandler = async ({ locals, params }) => {
  const ctx = await requireNotificationRuleManager(locals);
  await deleteRule(ctx, params.id!);
  return json({ ok: true });
};
