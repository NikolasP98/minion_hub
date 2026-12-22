import { sql } from 'drizzle-orm';
import type { CoreCtx } from '$server/auth/core-ctx';
import { withOrgCore } from '$server/db/with-org-core';

export async function listAssignedDrafts(ctx: CoreCtx, ownerFilter?: string) {
  if (!ctx.profileId) return [];
  const assigned = await withOrgCore(ctx, (tx) =>
    tx.execute<{
      id: string;
      snapshotAt: string;
      version: string | null;
      matchedPatient: boolean;
      reason: string | null;
      diagnoses: number;
      draftRef: string;
      canResume: boolean;
    }>(sql`select d.draft_ref || ':' || d.snapshot_at::text id,
    d.snapshot_at::text "snapshotAt", source_version version, matched_patient "matchedPatient", reason,
    diagnosis_count diagnoses,d.draft_ref "draftRef",exists(select from public.clinic_resumable_drafts(${ownerFilter ?? null}::uuid) can
      where can.draft_ref=d.draft_ref and can.snapshot_at=d.snapshot_at) "canResume" from public.clinic_assigned_drafts() d`),
  );
  return Array.from(assigned);
}

export async function resumeAssignedDraft(
  ctx: CoreCtx,
  draftRef: string,
  snapshotAt: string,
  ownerFilter?: string,
) {
  return withOrgCore(ctx, async (tx) => {
    const [row] = await tx.execute<{ id: string | null }>(sql`select public.clinic_resume_draft(
      ${draftRef},${snapshotAt}::timestamptz,${ownerFilter ?? null}::uuid) id`);
    return row?.id ?? null;
  });
}
