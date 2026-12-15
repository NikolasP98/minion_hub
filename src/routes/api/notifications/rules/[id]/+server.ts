import type { RequestHandler } from '@sveltejs/kit';
import { hiddenChannelsFor } from '$server/services/whatsapp-switch.service';
import { json, error } from '@sveltejs/kit';
import { z } from 'zod';
import { requireNotificationRuleManager } from '$server/services/notifications/authority';
import { parseBody } from '$server/api/validate';
import { listRules, updateRule, deleteRule } from '$server/services/notif.service';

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
  // Spec 168 owner rule: a rule on a switched-off channel is neither edited nor moved onto it.
  const hidden = await hiddenChannelsFor(locals);
  if (hidden.length > 0) {
    const current = (await listRules(ctx)).find((r) => r.id === params.id);
    if (
      (body.channel && hidden.includes(body.channel)) ||
      (current && hidden.includes(current.channel))
    )
      throw error(404, 'Not found');
  }
  const rule = await updateRule(ctx, params.id!, body);
  if (!rule) throw error(404);
  return json(rule);
};

export const DELETE: RequestHandler = async ({ locals, params }) => {
  const ctx = await requireNotificationRuleManager(locals);
  const hidden = await hiddenChannelsFor(locals);
  if (hidden.length > 0) {
    const current = (await listRules(ctx)).find((r) => r.id === params.id);
    if (current && hidden.includes(current.channel)) throw error(404, 'Not found');
  }
  await deleteRule(ctx, params.id!);
  return json({ ok: true });
};
