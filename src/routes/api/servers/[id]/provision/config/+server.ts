import type { RequestHandler } from '@sveltejs/kit';
import { error, json } from '@sveltejs/kit';
import { getServerCtx, requireCoreCtx } from '$server/auth/core-ctx';
import { requireAdmin } from '$server/auth/authorize';
import {
  getProvisionConfig,
  upsertProvisionConfig,
  deleteProvisionConfig,
} from '$server/services/provision.service';
import { listOffPluginIds } from '$server/services/plugin-org.service';
import { pluginDisabledResponse } from '$lib/server/plugin-route-access';
import { provisionFlags, skippedProvisionFlags } from '$lib/server/provision-plugin-flags';

export const GET: RequestHandler = async ({ locals, params }) => {
  requireAdmin(locals);
  const ctx = await requireCoreCtx(locals);
  try {
    const config = await getProvisionConfig(ctx, params.id!);
    if (!config) return json({ ok: true, config: null });

    // Redact API key — only indicate presence
    return json({
      ok: true,
      config: {
        ...config,
        apiKey: config.apiKey ? '••••••••' : null,
      },
    });
  } catch (e) {
    console.error(`[GET /api/servers/${params.id}/provision/config]`, e);
    return json(
      { ok: false, error: e instanceof Error ? e.message : 'Unknown error' },
      { status: 500 },
    );
  }
};

export const PUT: RequestHandler = async ({ locals, params, request }) => {
  requireAdmin(locals);
  if (!locals.tenantCtx) return pluginDisabledResponse();
  const ctx = await getServerCtx(locals, params.id!);
  if (!ctx) throw error(404);
  try {
    const body = await request.json();
    if (provisionFlags.some(([flag]) => body[flag] === true)) {
      const current = await getProvisionConfig(ctx, params.id!);
      for (const [flag] of provisionFlags) {
        if (body[flag] === true && current?.[flag] === true) delete body[flag];
      }
      if (
        provisionFlags.some(([flag]) => body[flag] === true) &&
        skippedProvisionFlags(body, await listOffPluginIds(ctx, ctx.gatewayId)).length
      )
        return pluginDisabledResponse();
    }
    const id = await upsertProvisionConfig(ctx, params.id!, body);
    return json({ ok: true, id });
  } catch (e) {
    console.error(`[PUT /api/servers/${params.id}/provision/config]`, e);
    return json(
      { ok: false, error: e instanceof Error ? e.message : 'Unknown error' },
      { status: 500 },
    );
  }
};

export const DELETE: RequestHandler = async ({ locals, params }) => {
  requireAdmin(locals);
  const ctx = await requireCoreCtx(locals);
  try {
    await deleteProvisionConfig(ctx, params.id!);
    return json({ ok: true });
  } catch (e) {
    console.error(`[DELETE /api/servers/${params.id}/provision/config]`, e);
    return json(
      { ok: false, error: e instanceof Error ? e.message : 'Unknown error' },
      { status: 500 },
    );
  }
};
