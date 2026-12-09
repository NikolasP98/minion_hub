import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireAuth } from '$server/auth/authorize';
import { requireCoreCtx } from '$server/auth/core-ctx';
import { uuidParamOr404 } from '$server/utils/uuid-param';
import { withPosOffersAccess } from '$server/services/pos-offers-access.service';
import { readPosNextOffers } from '$server/services/pos-next-offers.service';

/** POS hook authorization is necessary, but not authority for this snapshot. */
export const GET: RequestHandler = async ({ locals, params }) => {
  requireAuth(locals);
  const id = uuidParamOr404(params.id);
  const ctx = await requireCoreCtx(locals);
  const offers = await withPosOffersAccess(ctx, locals, id, readPosNextOffers);
  if (!offers.allowed) throw error(offers.status);
  return json(offers.value, { headers: { 'cache-control': 'private, no-store' } });
};
