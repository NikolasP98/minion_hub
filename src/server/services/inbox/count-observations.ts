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
// shortcut: see rules/appointment-overdue.ts — fixed Spanish strings, no per-viewer locale (the tick has no request locale).
const TITLE = 'Conteos físicos · Pendiente';
const BODY =
  'Registra lo contado. La confirmación guarda la observación; los ajustes de inventario mantienen su aprobación habitual.';

/** Core Notifications owns projection. The Stock transaction owns and locks the source fact. */
async function projectCountNotice(
  tx: CoreTx,
  event: PhysicalCountEvent,
  capability: 'stock:edit' | 'stock:manage',
): Promise<boolean> {
  physicalCountEventSchema.parse(event);
  if (
    !admitRelationships(countNotificationRelationships, [stockCountRelationships]).available ||
    !admitRelationships(stockCountRelationships, [countNotificationRelationships]).available
  )
    throw new Error('count_provider_unavailable');
  if (event.type !== 'stock.physical_count.due' || event.schemaVersion !== 1)
    throw new Error('count_event_unsupported');
  const inserted = await tx.execute(sql`insert into app_notifications
    (scope,org_id,capability,kind,severity,title,body,href,subject_type,subject_id,dedupe_key,data)
    values ('role',${event.orgId},${capability},'stock.physical_count.due','warning',
      ${TITLE},${BODY},
      ${`/stock/counts/${event.occurrenceId}`},'stock_count_occurrence',${event.occurrenceId},
      ${countNoticeKey(event.orgId, event.occurrenceId)},${JSON.stringify({ schemaVersion: 1, dueAt: event.dueAt })}::jsonb)
    on conflict (dedupe_key) where dedupe_key is not null do nothing returning id`);
  return inserted.length > 0;
}
async function resolveCountNotice(tx: CoreTx, orgId: string, id: string, at: Date): Promise<void> {
  await tx.execute(sql`update app_notifications set resolved_at=${at}
    where org_id=${orgId} and dedupe_key=${countNoticeKey(orgId, id)} and resolved_at is null`);
}

/** The direct connection Stock declares (`stockCountRelationships.consumes`): both run inside the
 *  Stock transaction, so the notice and its source commit or roll back together. */
export const countNoticeProjectV1 = {
  id: 'notifications.count_notice.project',
  version: 1,
  execute: projectCountNotice,
} as const;
export const countNoticeResolveV1 = {
  id: 'notifications.count_notice.resolve',
  version: 1,
  execute: resolveCountNotice,
} as const;
