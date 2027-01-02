import type { RequestHandler } from '@sveltejs/kit';
import { json, error } from '@sveltejs/kit';
import { z } from 'zod';
import { parseBody } from '$server/api/validate';
import { requireAdmin } from '$server/auth/authorize';
import { requireCoreCtx } from '$server/auth/core-ctx';
import { requireOrgCapability } from '$server/services/rbac.service';
import {
  getBuiltTool,
  updateBuiltTool,
  deleteBuiltTool,
  publishBuiltTool,
} from '$server/services/builder.service';

const updateSchema = z.object({
  action: z.literal('publish').optional(),
  revision: z.string().min(1).max(200).optional(),
  name: z.string().optional(),
  description: z.string().optional(),
  scriptCode: z.string().optional(),
  scriptLang: z.enum(['javascript', 'python', 'bash']).optional(),
  envVars: z.string().optional(),
  validationRules: z.string().optional(),
  executionConfig: z.string().optional(),
});

/** GET /api/builder/tools/:id — editor view and revision */
export const GET: RequestHandler = async ({ locals, params }) => {
  await requireOrgCapability(locals, 'tools', 'view');
  const ctx = await requireCoreCtx(locals);
  const tool = await getBuiltTool(ctx, params.id!);
  if (!tool) throw error(404, 'Tool not found');

  return json({ tool });
};

/** PUT /api/builder/tools/:id — save a draft or publish the reviewed revision */
export const PUT: RequestHandler = async ({ locals, params, request }) => {
  await requireOrgCapability(locals, 'tools', 'manage');
  const ctx = await requireCoreCtx(locals);
  const { action, revision, ...changes } = await parseBody(request, updateSchema);

  if (action === 'publish') {
    // Publishing a tool is a platform-admin action (owner decision, 29 December 2026).
    requireAdmin(locals);
    if (!revision) throw error(400, 'Tool revision is required');
    const published = await publishBuiltTool(ctx, params.id!, revision);
    if (!published) throw error(404, 'Tool not found');
    return json({ ok: true, ...published });
  }

  if (!revision) throw error(400, 'Tool revision is required');
  const saved = await updateBuiltTool(ctx, params.id!, changes, revision);
  return json({ ok: true, ...saved });
};

/** DELETE /api/builder/tools/:id */
export const DELETE: RequestHandler = async ({ locals, params }) => {
  await requireOrgCapability(locals, 'tools', 'manage');
  const ctx = await requireCoreCtx(locals);
  await deleteBuiltTool(ctx, params.id!);
  return json({ ok: true });
};
