import type { RankedContact } from './crm-contacts.service';

/**
 * Spec 168 channel projection shared by every contact read (detail page, GET API): identities
 * on a channel the organisation switched off are left out. Pair with
 * `getContactTimeline(…, hiddenChannels)` for the messages.
 */
export function hideContactChannels<T extends { identities: Array<{ channel: string }> }>(
  record: T,
  hiddenChannels: readonly string[],
): T {
  if (!hiddenChannels.length) return record;
  return {
    ...record,
    identities: record.identities.filter((i) => !hiddenChannels.includes(i.channel)),
  };
}

/** Hide channel metadata in both the SSR roster and its paginated API. */
export function hideRankedContactChannels(
  row: RankedContact,
  hidden: readonly string[],
): RankedContact {
  if (!hidden.length) return row;
  return {
    ...hideContactChannels(row, hidden),
    channels: row.channels.filter((channel) => !hidden.includes(channel)),
  };
}

export function visibleRosterChannelFilter(
  channel: string | undefined,
  hidden: readonly string[],
): string | undefined {
  if (!channel || !hidden.length) return channel;
  return (
    channel
      .split(',')
      .filter((value) => !hidden.includes(value.trim()))
      .join(',') || undefined
  );
}
