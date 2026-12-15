import type { PageServerLoad } from './$types';
import type { NotificationHealthSeed } from '$lib/notifications/worker-health';
import { requireNotificationRuleManager } from '$server/services/notifications/authority';
import { readNotificationWorkerHealth } from '$server/services/notifications/worker-health';
import { listRules, NOTIF_TABLES } from '$server/services/notif.service';
import { hiddenChannelsFor } from '$server/services/whatsapp-switch.service';

export const load: PageServerLoad = async ({ locals, depends }) => {
  const ctx = await requireNotificationRuleManager(locals);
  depends('settings:notifications');
  const [rules, healthSeed] = await Promise.all([
    listRules(ctx),
    readNotificationWorkerHealth(ctx.tenantId)
      .then((value): NotificationHealthSeed => ({
        actorId: ctx.profileId,
        orgId: ctx.tenantId,
        status: 'ready',
        value,
      }))
      .catch((): NotificationHealthSeed => ({
        actorId: ctx.profileId,
        orgId: ctx.tenantId,
        status: 'unavailable',
      })),
  ]);
  // Spec 168 owner rule: rules on a switched-off channel (WhatsApp) are kept, not shown.
  const hiddenChannels = await hiddenChannelsFor(locals);
  return {
    rules: rules.filter((r) => !hiddenChannels.includes(r.channel)),
    hiddenChannels,
    tables: NOTIF_TABLES,
    healthSeed,
  };
};
