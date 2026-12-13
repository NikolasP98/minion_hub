import { sql } from 'drizzle-orm';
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

/** Stored Journey inference has no channel provenance. */
export function visibleRosterMetaKeys(keys: string[], hidden: readonly string[]): string[] {
  return hidden.includes('whatsapp') ? keys.filter((key) => key !== '_journey') : keys;
}

/** Activity from the same non-bot ledger inputs as the full-channel CRM rollup. */
export function crmActivityWithoutWhatsApp(orgId: string, contactId?: string) {
  return sql`select ci.contact_id,
      max(coalesce(m.occurred_at, m.created_at)) as last_contact_at,
      min(coalesce(m.occurred_at, m.created_at)) as first_contact_at,
      max(coalesce(m.occurred_at, m.created_at)) filter (where m.direction = 'inbound') as last_inbound_at,
      max(coalesce(m.occurred_at, m.created_at)) filter (where m.direction = 'outbound') as last_outbound_at,
      count(*) as message_count,
      count(*) filter (where m.direction = 'inbound') as inbound_count,
      count(distinct m.channel)::int as channels_used
    from crm_contact_identities ci
    join messages m on m.org_id = ci.org_id and m.channel = ci.channel and m.chat_id = ci.external_id
      and m.is_bot is not true
    where ci.org_id = ${orgId} and ci.channel <> 'whatsapp'
      ${contactId ? sql`and ci.contact_id = ${contactId}` : sql``}
    group by ci.contact_id`;
}
