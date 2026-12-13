import type { PageServerLoad } from './$types';
import {
  pluginsUiList,
  getGatewayHttpUrlForUser,
  pluginsUiListAt,
  toHttpUrl,
} from '$lib/server/gateway-rpc';
import { requireOrgCapability } from '$server/services/rbac.service';
import type { PluginUiManifestOccupant } from '$lib/plugins/plugin-types';

import { getCoreCtx } from '$server/auth/core-ctx';
import { currentBuildChannel } from '$server/gateway-channel';
import { readLiveOrgGateway } from '$server/services/gateway-lease.service';
import { isPluginDisabledForOrg } from '$server/services/plugin-org.service';

export type PluginManifestErrorKind = 'originNotAllowed' | 'unreachable' | 'other';

function classifyError(message: string): PluginManifestErrorKind {
  if (/origin not allowed/i.test(message)) return 'originNotAllowed';
  if (/ECONN|fetch failed|timeout|gateway .* unreachable/i.test(message)) return 'unreachable';
  return 'other';
}

export const load: PageServerLoad = async ({ url, locals, parent, depends }) => {
  await requireOrgCapability(locals, 'settings', 'manage');
  depends('app:plugins');
  await parent(); // The layout resolves the page's channel assignment before this read.
  let entries: PluginUiManifestOccupant[] = [];
  let gatewayBaseUrl = '';
  let errorMessage: string | undefined;
  let errorKind: PluginManifestErrorKind | undefined;
  const ctx = await getCoreCtx(locals);
  const orgId = ctx?.tenantId;
  const channel = currentBuildChannel();
  let whatsappTarget: {
    orgId: string;
    channel: typeof channel;
    gatewayId: string;
    acquiredAt: string;
  } | null = null;
  let whatsappEnabled = true;
  try {
    const held = orgId ? await readLiveOrgGateway(orgId, channel) : null;
    if (held && ctx && orgId) {
      whatsappEnabled = !(await isPluginDisabledForOrg(ctx, held.gatewayId, 'whatsapp'));
      whatsappTarget = { orgId, channel, gatewayId: held.gatewayId, acquiredAt: held.acquiredAt };
      gatewayBaseUrl = toHttpUrl(held.url).replace(/\/+$/, '');
      entries = (await pluginsUiListAt(held, orgId)).filter(
        (entry) => entry.slot === 'settings.plugins',
      );
    } else {
      const [all, baseUrl] = await Promise.all([
        pluginsUiList(undefined, orgId),
        getGatewayHttpUrlForUser(undefined, orgId),
      ]);
      entries = all.filter(
        (entry) => entry.slot === 'settings.plugins' && entry.pluginId !== 'whatsapp',
      );
      gatewayBaseUrl = baseUrl;
    }
  } catch (err) {
    errorMessage = err instanceof Error ? err.message : String(err);
    errorKind = classifyError(errorMessage);
    console.warn('[settings/plugins] failed to load plugin UI manifest:', errorMessage);
  }

  if (
    whatsappTarget &&
    !whatsappEnabled &&
    !entries.some((entry) => entry.pluginId === 'whatsapp')
  ) {
    entries.push({
      pluginId: 'whatsapp',
      title: 'WhatsApp',
      icon: 'whatsapp',
      slot: 'settings.plugins',
      description: '',
      entrypoint: '',
    });
  }

  return {
    entries,
    whatsappTarget,
    whatsappEnabled,
    gatewayBaseUrl,
    error: errorMessage,
    errorKind,
    hubOrigin: url.origin,
  };
};
