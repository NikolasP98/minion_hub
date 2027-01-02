import { z } from 'zod';
import type { ModuleRelationships } from '../modules/relationships';

/** Stock's half, attached to the Stock module (`modules/stock/facts.ts`). */
export const stockCountRelationships = {
  publishes: [
    { id: 'stock.physical_count.due', version: 1 },
    { id: 'stock.physical_count.confirmed', version: 1 },
  ],
  capabilities: [
    { id: 'stock.physical_count.read', version: 1, mode: 'query' },
    { id: 'stock.physical_count.confirm', version: 1, mode: 'command' },
    { id: 'stock.physical_count.reconcile', version: 1, mode: 'command' },
    { id: 'stock.physical_count.scheduled_orgs', version: 1, mode: 'query' },
  ],
  // The notice opens and closes in the Stock transaction, so these are direct calls, not events.
  consumes: [
    { id: 'notifications.count_notice.project', version: 1, required: true },
    { id: 'notifications.count_notice.resolve', version: 1, required: true },
  ],
} as const satisfies ModuleRelationships;
/** Core Notifications' half. */
// shortcut: kept in the Stock contract file because core Notifications has no module entry, move it when Notifications becomes a module or gets its own contract file.
export const countNotificationRelationships = {
  subscribes: [{ event: 'stock.physical_count.due', version: 1, required: true }],
  capabilities: [
    { id: 'notifications.count_notice.project', version: 1, mode: 'command' },
    { id: 'notifications.count_notice.resolve', version: 1, mode: 'command' },
  ],
  consumes: [
    { id: 'stock.physical_count.read', version: 1, required: true },
    { id: 'stock.physical_count.reconcile', version: 1, required: true },
    { id: 'stock.physical_count.scheduled_orgs', version: 1, required: true },
  ],
} as const satisfies ModuleRelationships;

export const physicalCountEventSchema = z
  .object({
    type: z.enum(['stock.physical_count.due', 'stock.physical_count.confirmed']),
    schemaVersion: z.literal(1),
    orgId: z.uuid(),
    scheduleId: z.uuid(),
    occurrenceId: z.uuid(),
    dueAt: z.iso.datetime(),
    revision: z.number().int().positive(),
  })
  .strict();
export type PhysicalCountEvent = z.infer<typeof physicalCountEventSchema>;

/** Synchronous confirm capability input. An event is never used as this command. */
export const physicalCountConfirmationSchema = z
  .object({
    revision: z.number().int().min(1),
    entries: z
      .array(z.object({ itemId: z.uuid(), quantity: z.string().max(20) }).strict())
      .min(1)
      .max(100),
    observedAt: z.iso.datetime({ offset: true }),
    confirm: z.literal(true),
  })
  .strict();
export type PhysicalCountConfirmation = z.infer<typeof physicalCountConfirmationSchema>;

export type CountLine = {
  itemId: string;
  name: string;
  uom: string;
  systemQty: string;
  countedQty: string | null;
};
const DAY = 86_400_000;
export function nextCountDue(due: Date, intervalDays: number, confirmed: Date): Date {
  if (!Number.isInteger(intervalDays) || intervalDays < 1 || intervalDays > 366)
    throw new RangeError('count_interval_invalid');
  const interval = intervalDays * DAY;
  return new Date(
    due.getTime() +
      Math.max(1, Math.floor((confirmed.getTime() - due.getTime()) / interval) + 1) * interval,
  );
}
export function normalizeCountQuantity(value: string): string {
  if (!/^(0|[1-9][0-9]{0,11})(\.[0-9]{1,6})?$/.test(value))
    throw new RangeError('count_quantity_invalid');
  return value.includes('.') ? value.replace(/0+$/, '').replace(/\.$/, '') : value;
}
/** Exact complete selection, never trust a client-provided snapshot or item name. */
export function enterCountLines(
  lines: readonly CountLine[],
  entries: readonly { itemId: string; quantity: string }[],
): CountLine[] {
  if (
    entries.length !== lines.length ||
    new Set(entries.map((e) => e.itemId)).size !== lines.length
  )
    throw new RangeError('count_selection_mismatch');
  const quantities = new Map(entries.map((e) => [e.itemId, normalizeCountQuantity(e.quantity)]));
  return lines.map((line) => {
    const countedQty = quantities.get(line.itemId);
    if (countedQty === undefined) throw new RangeError('count_selection_mismatch');
    return { ...line, countedQty };
  });
}
