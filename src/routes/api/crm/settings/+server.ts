import type { RequestHandler } from '@sveltejs/kit';
import { json, error } from '@sveltejs/kit';
import { z } from 'zod';
import { getCoreCtx } from '$server/auth/core-ctx';
import { parseBody } from '$server/api/validate';
import { requireOrgCapability } from '$server/services/rbac.service';
import { writeBusinessDescription } from '$server/services/crm-settings.service';
import { BUSINESS_DESCRIPTION_MAX_LENGTH } from '$lib/components/crm/business-description';

const putSchema = z
  .object({ businessDescription: z.string().max(BUSINESS_DESCRIPTION_MAX_LENGTH) })
  .strict();

/**
 * PUT /api/crm/settings { businessDescription } → { businessDescription } as stored.
 * Owners and administrators only: stricter than the other CRM settings, which need just the
 * `crm:edit` that apiWriteCapability enforces centrally for managers and staff too.
 */
export const PUT: RequestHandler = async ({ locals, request }) => {
  const ctx = await getCoreCtx(locals);
  if (!ctx) throw error(401);
  await requireOrgCapability(locals, 'settings', 'manage');
  const body = await parseBody(request, putSchema);
  return json({
    businessDescription: await writeBusinessDescription(ctx, body.businessDescription),
  });
};
