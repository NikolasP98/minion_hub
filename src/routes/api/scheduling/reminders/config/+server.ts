import { requireSchedulingRead } from '$server/auth/scheduling-read';
import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from '@sveltejs/kit';
import { z } from 'zod';
import { getCoreCtx } from '$server/auth/core-ctx';
import { requireOrgCapability } from '$server/services/rbac.service';
import { parseBody } from '$server/api/validate';
import { isModuleEnabled } from '$server/services/modules.service';
import { getReminderConfig, saveReminderConfig } from '$server/services/reminder-config.service';
import type { ReminderStage, ReminderChannel } from '$server/db/pg-reminders-schema';
import { normalizeTestPhones, TEST_PHONES_MAX } from '$server/services/reminder-egress';
import { reminderChannelsRequiringAdmission } from '$server/services/plugin-off-senders';
import { automationChannelsAllowed, pluginDisabledResponse } from '$lib/server/plugin-route-access';
import type { ReminderConfigPatch } from '$server/services/reminder-config.service';

// stages/channels are loose JSON blobs — kept as z.unknown() per plan (no deep
// structural schema in this pass); per-item shape is validated below as before.
const putSchema = z.object({
  enabled: z.boolean().optional(),
  stages: z.array(z.unknown()).optional(),
  channels: z.array(z.unknown()).optional(),
  channel: z.string().max(100).optional(),
  accountId: z.string().max(200).nullable().optional(),
  personalize: z.boolean().optional(),
  inferConfirmation: z.boolean().optional(),
  locale: z.string().max(20).optional(),
  fromName: z.string().max(200).nullable().optional(),
  negationWaitHours: z.number().int().min(1).max(168).optional(),
  testPhones: z.array(z.string().max(40)).max(TEST_PHONES_MAX).nullable().optional(),
});

export const GET: RequestHandler = async ({ locals }) => {
  const ctx = await requireSchedulingRead(locals);
  return json({ config: await getReminderConfig(ctx) });
};

export const PUT: RequestHandler = async ({ locals, request }) => {
  await requireOrgCapability(locals, 'scheduling', 'manage');
  const ctx = await getCoreCtx(locals);
  if (!ctx) throw error(401);
  if (!(await isModuleEnabled(ctx, 'scheduling'))) throw error(403, 'scheduling module disabled');
  const b = await parseBody(request, putSchema);
  const stages = Array.isArray(b.stages)
    ? (b.stages as Array<Record<string, unknown>>).map(
        (s) =>
          ({
            key: String(s.key),
            ...(s.minutesBefore != null ? { minutesBefore: Number(s.minutesBefore) } : {}),
            ...(s.enabled !== undefined ? { enabled: s.enabled === true } : {}),
            ...(s.recipients
              ? { recipients: String(s.recipients) as ReminderStage['recipients'] }
              : {}),
          }) as ReminderStage,
      )
    : undefined;
  const channels = Array.isArray(b.channels)
    ? (b.channels as Array<Record<string, unknown>>)
        .filter((c) => c && c.channel)
        .map(
          (c) =>
            ({
              channel: String(c.channel),
              accountId: c.accountId ? String(c.accountId) : null,
            }) as ReminderChannel,
        )
    : undefined;
  let testPhones: string[] | null | undefined;
  try {
    testPhones = b.testPhones === undefined ? undefined : normalizeTestPhones(b.testPhones);
  } catch {
    throw error(400, 'invalid test phone');
  }
  const patch: ReminderConfigPatch = {
    ...(b.enabled !== undefined ? { enabled: b.enabled === true } : {}),
    ...(stages ? { stages } : {}),
    ...(channels ? { channels } : {}),
    ...(b.channel !== undefined ? { channel: String(b.channel) } : {}),
    ...(b.accountId !== undefined ? { accountId: b.accountId ? String(b.accountId) : null } : {}),
    ...(b.personalize !== undefined ? { personalize: b.personalize === true } : {}),
    ...(b.inferConfirmation !== undefined
      ? { inferConfirmation: b.inferConfirmation === true }
      : {}),
    ...(b.locale !== undefined ? { locale: String(b.locale) } : {}),
    ...(b.fromName !== undefined ? { fromName: b.fromName ? String(b.fromName) : null } : {}),
    ...(b.negationWaitHours !== undefined ? { negationWaitHours: b.negationWaitHours } : {}),
    ...(testPhones !== undefined ? { testPhones } : {}),
  };
  const previous =
    patch.enabled === true ||
    patch.channels ||
    patch.stages ||
    patch.channel !== undefined ||
    patch.accountId !== undefined
      ? await getReminderConfig(ctx)
      : undefined;
  if (previous) {
    if (
      !(await automationChannelsAllowed(ctx, reminderChannelsRequiringAdmission(previous, patch)))
    )
      return pluginDisabledResponse();
  }
  const saved = previous
    ? await saveReminderConfig(ctx, patch, previous)
    : await saveReminderConfig(ctx, patch);
  if (saved === false) return json({ code: 'reminder_config_changed' }, { status: 409 });
  return json({ ok: true });
};
