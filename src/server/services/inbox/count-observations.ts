import * as m from '$lib/paraglide/messages';
import { admitRelationships } from '$lib/modules/relationships';
import { countNotificationRelationships } from '$lib/stock/physical-count-contracts';
import { sql } from 'drizzle-orm';
import type { CoreTx } from '$server/db/with-org-core';
import {
  physicalCountEventSchema,
  stockCountRelationships,
  type PhysicalCountEvent,
} from '$lib/stock/physical-count-contracts';
export { countNotificationRelationships as relationships } from '$lib/stock/physical-count-contracts';

export function countNoticeKey(orgId: string, id: string): string {
  return `stock-count:${orgId}:${id}`;
}
/** Core Notifications owns projection. The Stock transaction owns and locks the source fact. */
export async function projectCountNotice(
  tx: CoreTx,
  event: PhysicalCountEvent,
  capability: 'stock:edit' | 'stock:manage',
): Promise<boolean> {
  physicalCountEventSchema.parse(event);
  if (!admitRelationships(countNotificationRelationships, [stockCountRelationships]).available)
    throw new Error('count_provider_unavailable');
  if (event.type !== 'stock.physical_count.due' || event.schemaVersion !== 1)
    throw new Error('count_event_unsupported');
  const inserted = await tx.execute(sql`insert into app_notifications
    (scope,org_id,capability,kind,severity,title,body,href,subject_type,subject_id,dedupe_key,data)
    values ('role',${event.orgId},${capability},'stock.physical_count.due','warning',
      ${`${m.count_title()} · ${m.count_due()}`},${m.count_observation_only()},
      ${`/stock/counts/${event.occurrenceId}`},'stock_count_occurrence',${event.occurrenceId},
      ${countNoticeKey(event.orgId, event.occurrenceId)},${JSON.stringify({ schemaVersion: 1, dueAt: event.dueAt })}::jsonb)
    on conflict (dedupe_key) where dedupe_key is not null do nothing returning id`);
  return inserted.length > 0;
}
export async function resolveCountNotice(
  tx: CoreTx,
  orgId: string,
  id: string,
  at: Date,
): Promise<void> {
  await tx.execute(sql`update app_notifications set resolved_at=${at}
    where org_id=${orgId} and dedupe_key=${countNoticeKey(orgId, id)} and resolved_at is null`);
}
