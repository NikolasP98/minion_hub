import type { RequestHandler } from '@sveltejs/kit';
import { json } from '@sveltejs/kit';
import { getCoreCtx } from '$server/auth/core-ctx';
import { setPluginDisabledForOrg } from '$server/services/org-config-sync.service';
import { requireOrgCapability } from '$server/services/rbac.service';
import { resolveOrgGatewayRpc } from '$lib/server/gateway-rpc';
import { currentBuildChannel } from '$server/gateway-channel';

export const POST: RequestHandler = async ({ locals, params, request }) => {
  // `plugins.org.set` below runs with the org gateway's operator token, so the
  // org gate lives here: owner/admin (settings:manage) or platform admin; a
  // plain member gets 403 (spec 045 N4). The central hooks write guard maps
  // this path to the same capability; this keeps the route safe on its own.
  await requireOrgCapability(locals, 'settings', 'manage');
  const pluginId = params.id ?? '';
  if (!pluginId) return json({ error: 'pluginId required' }, { status: 400 });
  // Per-org enable/disable: plugins are installed globally on the shared
  // gateway, but each org toggles them independently. Scope the write to the
  // acting user's org so it never affects other tenants.
  const ctx = await getCoreCtx(locals);
  if (!ctx) return json({ error: 'no active organization' }, { status: 400 });
  const orgId = ctx.tenantId;
  let body: { enabled?: unknown; buildChannel?: unknown; gatewayId?: unknown } | null;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'invalid json body' }, { status: 400 });
  }
  if (typeof body?.enabled !== 'boolean') {
    return json({ error: 'enabled boolean required' }, { status: 400 });
  }
  if (
    (body.buildChannel !== 'prd' && body.buildChannel !== 'dev') ||
    typeof body.gatewayId !== 'string' ||
    !body.gatewayId
  ) {
    return json({ error: 'buildChannel and gatewayId required' }, { status: 400 });
  }

  const channel = currentBuildChannel();
  const changed = () => json({ ok: false, code: 'gateway_changed' }, { status: 409 });
  if (body.buildChannel !== channel) return changed();

  try {
    const gateway = await resolveOrgGatewayRpc(orgId, channel);
    if (gateway.gatewayId !== body.gatewayId) return changed();
    // DB is the source of truth (org-scope → DB). Write first, RLS-scoped to this
    // org. `disabled` is the inverse of `enabled`.
    await setPluginDisabledForOrg(ctx, gateway.gatewayId, pluginId, !body.enabled);

    // Keep the live gateway in sync via `plugins.org.set` — it read-modify-writes
    // `plugins.orgDisabled[pluginId]` authoritatively (handles the re-enable
    // delete) and never restarts the shared gateway. On a fresh-disk redeploy the
    // gateway recovers this state from the DB via reconcileOrgConfig.
    const result = await gateway.call<{
      ok: boolean;
      restartRequired: boolean;
      errors?: string[];
    }>('plugins.org.set', { pluginId, orgId, enabled: body.enabled });
    if (!result.ok) {
      console.error('[plugin toggle] gateway rejected reconciliation', result.errors);
      return json({ ok: false, error: 'plugin_gateway_unavailable' }, { status: 502 });
    }
    return json({ ok: true, restartRequired: result.restartRequired === true });
  } catch (err) {
    console.error('[plugin toggle] gateway reconciliation failed', err);
    return json({ ok: false, error: 'plugin_gateway_unavailable' }, { status: 502 });
  }
};
