import type { PageServerLoad } from './$types';
import { pluginsUiList, resolveOrgGatewayRpc, toHttpUrl } from '$lib/server/gateway-rpc';
import { requireOrgCapability } from '$server/services/rbac.service';
import type { PluginUiManifestOccupant } from '$lib/plugins/plugin-types';

export type PluginManifestErrorKind = 'originNotAllowed' | 'unreachable' | 'other';

function classifyError(message: string): PluginManifestErrorKind {
  if (/origin not allowed/i.test(message)) return 'originNotAllowed';
  if (/ECONN|fetch failed|timeout|gateway .* unreachable/i.test(message)) return 'unreachable';
  return 'other';
}

export const load: PageServerLoad = async ({ url, locals }) => {
  await requireOrgCapability(locals, 'settings', 'manage');
  let entries: PluginUiManifestOccupant[] = [];
  let gatewayBaseUrl = '';
  let errorMessage: string | undefined;
  let errorKind: PluginManifestErrorKind | undefined;
  // Per-org enable/disable: the gateway computes each entry's `orgEnabled`
  // against the acting user's org. The hub→gateway connection uses an admin
  // token with no org claim, so pass the org explicitly.
  const orgId = locals.orgId ?? locals.tenantCtx?.tenantId ?? undefined;
  let gatewayId: string | null = null;
  try {
    if (!orgId) throw new Error('No active organization.');
    const gateway = await resolveOrgGatewayRpc(orgId);
    const all = await pluginsUiList(undefined, orgId, gateway);
    entries = all.filter((entry) => entry.slot === 'settings.plugins');
    gatewayBaseUrl = toHttpUrl(gateway.url).replace(/\/+$/, '');
    gatewayId = gateway.gatewayId;
  } catch (err) {
    errorMessage = err instanceof Error ? err.message : String(err);
    errorKind = classifyError(errorMessage);
    console.warn('[settings/plugins] failed to load plugin UI manifest:', errorMessage);
  }

  return {
    entries,
    orgId,
    gatewayId,
    gatewayBaseUrl,
    error: errorMessage,
    errorKind,
    hubOrigin: url.origin,
  };
};
