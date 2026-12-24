import type { RequestHandler } from '@sveltejs/kit';
import { json, error } from '@sveltejs/kit';
import { z } from 'zod';
import { getCoreCtx } from '$server/auth/core-ctx';
import { parseBody } from '$server/api/validate';
import { ownerFilter, shouldMaskSensitive } from '$server/services/rbac.service';
import { findDuplicates, mergeContacts } from '$server/services/crm-cleanup.service';
import { readInstagramProjection } from '$server/services/meta/instagram-request';

/** GET /api/crm/cleanup/duplicates — likely-duplicate groups (by DNI / name). */
export const GET: RequestHandler = async ({ locals, platform }) => {
  const ctx = await getCoreCtx(locals);
  if (!ctx) throw error(401);
  // Same record-level + field-level scope as the /crm/settings page load.
  const [ownerId, maskSensitive] = await Promise.all([
    ownerFilter(locals, 'crm'),
    shouldMaskSensitive(locals, 'crm'),
  ]);
  const projection = await readInstagramProjection(ctx, platform, () => {});
  return json(
    {
      groups: await findDuplicates(ctx, {
        ownerId,
        maskSensitive,
        instagramOff: projection?.includeInstagram === false,
      }),
    },
    { headers: { 'Cache-Control': 'private, no-store' } },
  );
};

const postSchema = z.object({
  survivorId: z.string().min(1).max(200),
  loserIds: z.array(z.string().max(200)),
  /** Conflict-resolver choices applied to the survivor (name + custom_fields keys). */
  overrides: z
    .object({
      displayName: z.string().max(500).optional(),
      customFields: z.record(z.string(), z.unknown()).optional(),
    })
    .optional(),
});

/** POST /api/crm/cleanup/duplicates { survivorId, loserIds[], overrides? } — merge. */
export const POST: RequestHandler = async ({ locals, request }) => {
  const ctx = await getCoreCtx(locals);
  if (!ctx) throw error(401);
  const body = await parseBody(request, postSchema);
  const [ownerId, maskSensitive] = await Promise.all([
    ownerFilter(locals, 'crm'),
    shouldMaskSensitive(locals, 'crm'),
  ]);
  await mergeContacts(ctx, body.survivorId, body.loserIds, body.overrides, {
    canWriteSensitiveFields: !maskSensitive,
    ownerId: ownerId ?? null,
  });
  return json({ ok: true });
};
