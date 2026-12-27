import type { RequestHandler } from '@sveltejs/kit';
import { json, error } from '@sveltejs/kit';
import { z } from 'zod';
import { getCoreCtx } from '$server/auth/core-ctx';
import { isModuleEnabled } from '$server/services/modules.service';
import { requireOrgCapability } from '$server/services/rbac.service';
import { findUnusedReservation } from '$server/services/pos/unused-reservation';

const querySchema = z.object({
  partyId: z.uuid(),
  productIds: z.array(z.uuid()).min(1).max(50),
  exceptTicketId: z.uuid().nullable(),
});

/**
 * GET /api/pos/reservations?partyId=&productId=&productId=&exceptTicketId=
 * The client's latest paid and still unused reservation of one of these
 * services, or null. The till warns with it before a second charge.
 */
export const GET: RequestHandler = async ({ locals, url }) => {
  const ctx = await getCoreCtx(locals);
  if (!ctx) throw error(401);
  if (!(await isModuleEnabled(ctx, 'pos'))) throw error(404);
  await requireOrgCapability(locals, 'pos', 'view');
  const query = querySchema.safeParse({
    partyId: url.searchParams.get('partyId'),
    productIds: url.searchParams.getAll('productId'),
    exceptTicketId: url.searchParams.get('exceptTicketId'),
  });
  if (!query.success) throw error(400, 'invalid query');
  return json({ reservation: await findUnusedReservation(ctx, query.data) });
};
