export function notificationKeepsSending(rule: { enabled: boolean }): boolean {
  return rule.enabled;
}

export function activeReminderStageKeys(stages: unknown): string[] {
  if (!Array.isArray(stages)) return [];
  return stages.flatMap((stage: { key?: unknown; enabled?: unknown } | null) =>
    typeof stage?.key === 'string' && stage.enabled !== false ? [stage.key] : [],
  );
}

export function reminderKeepsSending(config: { enabled: boolean; stages?: unknown }): boolean {
  return config.enabled && activeReminderStageKeys(config.stages).length > 0;
}

export function doorFollowUpKeepsSending(door: {
  kind: string;
  active: boolean;
  followUp: unknown;
}): boolean {
  const setting = door.followUp as { enabled?: unknown } | null | undefined;
  return door.kind === 'form' && door.active && setting?.enabled === true;
}

export function flowSendChannels(nodes: unknown): string[] {
  if (!Array.isArray(nodes)) return [];
  const channels = new Set<string>();
  for (const value of nodes) {
    const node = value as
      { type?: unknown; data?: { channel?: unknown; destinations?: unknown } } | undefined;
    if (node?.type !== 'channel' && node?.type !== 'handoff') continue;
    const { channel, destinations } = node.data ?? {};
    if (typeof channel === 'string' && channel) channels.add(channel);
    if (Array.isArray(destinations)) {
      for (const item of destinations) {
        if (typeof item?.channel === 'string' && item.channel) channels.add(item.channel);
      }
    }
  }
  return [...channels];
}
