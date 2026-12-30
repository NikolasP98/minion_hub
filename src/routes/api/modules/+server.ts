import type { RequestHandler } from '@sveltejs/kit';
import { json, error } from '@sveltejs/kit';
import { z } from 'zod';
import { parseBody } from '$server/api/validate';
import { getCoreCtx } from '$server/auth/core-ctx';
import { requireAuth } from '$server/auth/authorize';
import { isSimulating } from '$server/auth/effective-authority';
import { listModuleStates, setModuleEnabled } from '$server/services/modules.service';

const moduleSwitch = z.strictObject({ moduleId: z.string(), enabled: z.boolean() });

export const GET: RequestHandler = async ({ locals }) => {
  const ctx = await getCoreCtx(locals);
  if (!ctx) throw error(401);
  return json({ modules: await listModuleStates(ctx) });
};

export const PUT: RequestHandler = async ({ locals, request }) => {
  const user = requireAuth(locals);
  if (locals.roleSimulation?.active || isSimulating()) {
    throw error(403, 'Module switches cannot be changed during role simulation');
  }
  const ctx = await getCoreCtx(locals);
  if (!ctx) throw error(401);
  const body = await parseBody(request, moduleSwitch);
  await setModuleEnabled(ctx, body.moduleId, body.enabled, {
    requireOrganizationAdministrator: user.role !== 'admin',
  });
  return json({ ok: true });
};
