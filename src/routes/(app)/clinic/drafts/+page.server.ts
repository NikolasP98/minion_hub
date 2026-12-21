import { error } from '@sveltejs/kit';
import { sql } from 'drizzle-orm';
import { requireCoreCtx } from '$server/auth/core-ctx';
import { withOrgCore } from '$server/db/with-org-core';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, setHeaders }) => {
  // TODO(handoff): Wire revisioned clinical continuation after cutover. This
  // archive review deliberately has no mutation (Hub #1627).
  const ctx = await requireCoreCtx(locals);
  if (!ctx.profileId) throw error(404, 'Not found');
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
  if (!assigned.length) throw error(404, 'Not found');
  setHeaders({ 'cache-control': 'private, no-store' });
  return { drafts: Array.from(assigned) };
};
