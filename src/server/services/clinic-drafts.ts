import { sql } from 'drizzle-orm';
import type { CoreCtx } from '$server/auth/core-ctx';
import { withOrgCore } from '$server/db/with-org-core';

export async function listAssignedDrafts(ctx: CoreCtx) {
  if (!ctx.profileId) return [];
  const assigned = await withOrgCore(ctx, (tx) =>
    tx.execute<{
      id: string;
      snapshotAt: string;
      version: string | null;
      matchedPatient: boolean;
      reason: string | null;
      diagnoses: number;
    }>(sql`select draft_ref || ':' || snapshot_at::text id,
    snapshot_at::text "snapshotAt", source_version version, matched_patient "matchedPatient", reason,
    diagnosis_count diagnoses from public.clinic_assigned_drafts()`),
  );
  return Array.from(assigned);
}
