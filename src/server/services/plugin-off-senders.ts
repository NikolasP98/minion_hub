import { eq } from 'drizzle-orm';
import { pluginForChannel } from '$lib/plugins/channel-plugin';
import {
  activeReminderStageKeys,
  doorFollowUpKeepsSending,
  flowSendChannels,
  notificationKeepsSending,
  reminderKeepsSending,
} from '$lib/plugins/plugin-off-senders';
import type { CoreCtx } from '$server/auth/core-ctx';
import { notifRules } from '$server/db/pg-notifications-schema';
import { crmDoors } from '$server/db/pg-doors-schema';
import { flows } from '$server/db/pg-schema/flows';
import { withOrgCore } from '$server/db/with-org-core';
import {
  effectiveChannels,
  getReminderConfig,
  type ReminderConfigPatch,
} from './reminder-config.service';
import type { SchedReminderConfig } from '$server/db/pg-reminders-schema';

export { doorFollowUpKeepsSending, notificationKeepsSending, reminderKeepsSending };

type ReminderConfig = Pick<
  SchedReminderConfig,
  'enabled' | 'stages' | 'channels' | 'channel' | 'accountId'
>;
type SenderSnapshot = {
  rules?: readonly { channel: string; enabled: boolean }[];
  reminder?: ReminderConfig;
  doors?: readonly { kind: string; active: boolean; followUp: unknown }[];
  flows?: readonly string[];
};
export type OffSenderSummary = Record<string, { confirmed: number; flowsMaySend: boolean }>;

export function summarizeOffSenders(
  off: readonly string[],
  snapshot: SenderSnapshot,
): OffSenderSummary {
  const counts = new Map(off.map((plugin) => [plugin, { confirmed: 0, flowsMaySend: false }]));
  const byChannel = (channel: string) => counts.get(pluginForChannel(channel) ?? '');
  const count = (channel: string) => {
    const row = byChannel(channel);
    if (row) row.confirmed++;
  };
  for (const rule of snapshot.rules ?? []) if (notificationKeepsSending(rule)) count(rule.channel);
  if (snapshot.reminder && reminderKeepsSending(snapshot.reminder)) {
    for (const sender of effectiveChannels(snapshot.reminder)) count(sender.channel);
  }
  for (const door of snapshot.doors ?? []) if (doorFollowUpKeepsSending(door)) count('whatsapp');
  for (const graph of snapshot.flows ?? []) {
    let nodes: unknown;
    try {
      nodes = JSON.parse(graph);
    } catch {
      continue;
    }
    for (const channel of flowSendChannels(nodes)) {
      const row = byChannel(channel);
      if (row) row.flowsMaySend = true;
    }
  }
  return Object.fromEntries(counts);
}

export async function loadOffSenderSummary(
  ctx: CoreCtx,
  off: readonly string[],
): Promise<OffSenderSummary> {
  if (!off.length) return {};
  const reminder = await getReminderConfig(ctx);
  const snapshot = await withOrgCore(ctx, async (tx) => {
    const rules = await tx
      .select({ enabled: notifRules.enabled, channel: notifRules.channel })
      .from(notifRules)
      .where(eq(notifRules.orgId, ctx.tenantId));
    const doors = await tx
      .select({ kind: crmDoors.kind, active: crmDoors.active, followUp: crmDoors.followUp })
      .from(crmDoors)
      .where(eq(crmDoors.orgId, ctx.tenantId));
    const graphs = await tx
      .select({ nodes: flows.nodes })
      .from(flows)
      .where(eq(flows.tenantId, ctx.tenantId));
    return { rules, doors, flows: graphs.map((graph) => graph.nodes) };
  });
  return summarizeOffSenders(off, { ...snapshot, reminder });
}

/** Compare what the worker would resolve, including an empty array revealing legacy fields. */
export function reminderChannelsNewlyArmed(
  before: SchedReminderConfig,
  patch: ReminderConfigPatch,
): string[] {
  const after = { ...before, ...patch };
  if (!after.enabled) return [];
  const activeStages = new Set(activeReminderStageKeys(before.stages));
  const newStage = activeReminderStageKeys(after.stages).some((key) => !activeStages.has(key));
  const afterSenders = effectiveChannels(after);
  if (!before.enabled || newStage) return afterSenders.map((sender) => sender.channel);
  const beforeSenders = effectiveChannels(before);
  return afterSenders
    .filter(
      (sender) =>
        !beforeSenders.some(
          (old) => old.channel === sender.channel && old.accountId === sender.accountId,
        ),
    )
    .map((sender) => sender.channel);
}
