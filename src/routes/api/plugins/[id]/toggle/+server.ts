import type { RequestHandler } from '@sveltejs/kit';
import { json } from '@sveltejs/kit';
import { getCoreCtx } from '$server/auth/core-ctx';
import {
  setPluginDisabledForOrg,
  setWhatsAppDisabledForLease,
} from '$server/services/org-config-sync.service';
import { requireOrgCapability } from '$server/services/rbac.service';
import { resolveOrgGatewayRpc, gatewayCallToInstance } from '$lib/server/gateway-rpc';

import { rejectSimulatedDelegation } from '$server/auth/effective-authority';
import { currentBuildChannel } from '$server/gateway-channel';
import { readLiveOrgGateway } from '$server/services/gateway-lease.service';

type ToggleResult = { ok: boolean; restartRequired: boolean; errors?: string[] };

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
  let body: {
    enabled?: unknown;
    target?: { orgId?: unknown; channel?: unknown; gatewayId?: unknown; acquiredAt?: unknown };
  } | null;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'invalid json body' }, { status: 400 });
  }
  if (typeof body?.enabled !== 'boolean') {
    return json({ error: 'enabled boolean required' }, { status: 400 });
  }

  if (pluginId === 'whatsapp') rejectSimulatedDelegation();
  try {
    if (pluginId === 'whatsapp') {
      const changed = () => json({ ok: false, code: 'switch_scope_changed' }, { status: 409 });
      const channel = currentBuildChannel();
      const target = body.target;
      if (
        target?.orgId !== orgId ||
        target.channel !== channel ||
        typeof target.gatewayId !== 'string' ||
        typeof target.acquiredAt !== 'string'
      )
        return changed();
      const held = await readLiveOrgGateway(orgId, channel);
      if (!held || held.gatewayId !== target.gatewayId || held.acquiredAt !== target.acquiredAt)
        return changed();
      if (!(await setWhatsAppDisabledForLease(ctx, { ...held, channel }, !body.enabled)))
        return changed();
      return json(
        await gatewayCallToInstance<ToggleResult>(held.url, held.token, 'plugins.org.set', {
          pluginId,
          orgId,
          enabled: body.enabled,
        }),
      );
    }
    const gateway = await resolveOrgGatewayRpc(orgId);
    // DB is the source of truth (org-scope → DB). Write first, RLS-scoped to this
    // org. `disabled` is the inverse of `enabled`.
    await setPluginDisabledForOrg(ctx, gateway.gatewayId, pluginId, !body.enabled);

    // Keep the live gateway in sync via `plugins.org.set` — it read-modify-writes
    // `plugins.orgDisabled[pluginId]` authoritatively (handles the re-enable
    // delete) and never restarts the shared gateway. On a fresh-disk redeploy the
    // gateway recovers this state from the DB via reconcileOrgConfig.
    const result = await gateway.call<ToggleResult>('plugins.org.set', {
      pluginId,
      orgId,
      enabled: body.enabled,
    });
    return json(result);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return json({ ok: false, error: message }, { status: 502 });
  }
};
