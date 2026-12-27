import type { RequestHandler } from '@sveltejs/kit';
import { json, error } from '@sveltejs/kit';
import { z } from 'zod';
import { requireAuth } from '$server/auth/authorize';
import { unsubscribeFromIdentity } from '$server/services/shared-identity.service';

const identityScope = z.guid();

/** DELETE /api/shared-identities/:identityId?organizationId=... revokes within the active org. */
export const DELETE: RequestHandler = async ({ locals, params, url }) => {
  const user = requireAuth(locals);
  const orgId = locals.orgId ?? locals.tenantCtx?.tenantId;
  if (!orgId) throw error(400, 'active organization required');
  const sourceOrgs = url.searchParams.getAll('organizationId');
  const identityId = identityScope.safeParse(params.identityId);
  if (
    !identityId.success ||
    sourceOrgs.length !== 1 ||
    !identityScope.safeParse(sourceOrgs[0]).success
  ) {
    throw error(400, 'identity and source organization are required');
  }
  if (sourceOrgs[0] !== orgId) throw error(409, 'active organization has changed');
  await unsubscribeFromIdentity(user.id, identityId.data, orgId);
  return json({ ok: true });
};
