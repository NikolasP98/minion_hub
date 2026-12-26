import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { CoreTx } from '$server/db/with-org-core';

const importedHistory = z.object({
  snapshotAt: z.string(),
  folder: z
    .object({
      code: z.string().nullable(),
      physicalCode: z.string().nullable(),
      location: z.string().nullable(),
    })
    .nullable(),
  events: z.array(
    z.object({
      kind: z.enum(['consultation', 'control']),
      reference: z.string(),
      consultation: z.string(),
      at: z.string().nullable(),
      status: z.string().nullable(),
    }),
  ),
  truncated: z.boolean(),
});

export async function readImportedHistory(tx: CoreTx, caseId: string, owner?: string) {
  const [row] = await tx.execute<{ history: unknown }>(sql`
    select public.clinic_imported_history(${caseId}::uuid, ${owner ?? null}::uuid) history`);
  return row?.history == null ? null : importedHistory.parse(row.history);
}
