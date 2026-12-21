import type { PageServerLoad } from './$types';
import { orgPluginEntries, pluginSwitchReadFailure } from '$lib/server/org-plugin-entries';
import { requireOrgCapability } from '$server/services/rbac.service';
import { isDenied, readDataset } from '$server/auth/dataset-ctx';
import { loadOffSenderSummary, type OffSenderSummary } from '$server/services/plugin-off-senders';

export const load: PageServerLoad = async ({ url, locals, depends }) => {
  await requireOrgCapability(locals, 'settings', 'manage');
  depends('settings:plugins');
  const hubOrigin = url.origin;
  try {
    const inventory = await orgPluginEntries(locals);
    const summary = inventory.off.length
      ? await readDataset(locals, 'settings', (ctx) =>
          loadOffSenderSummary(ctx, inventory.off),
        ).catch((cause: unknown) => {
          console.warn('[settings/plugins] sender counts unavailable', cause);
          return {};
        })
      : {};
    const offSenderSummary: OffSenderSummary = isDenied(summary) ? {} : summary;
    return {
      entries: inventory.entries.filter((entry) => entry.slot === 'settings.plugins'),
      offEntries: inventory.offEntries,
      // Keep sender counts aligned with these rows without publishing a second plugin identifier.
      offSenderSummary: inventory.offEntries.map(
        ({ pluginId }) => offSenderSummary[pluginId] ?? null,
      ),
      orgId: inventory.orgId,
      gatewayId: inventory.gatewayId,
      buildChannel: inventory.buildChannel,
      gatewayBaseUrl: inventory.gatewayBaseUrl,
      hubOrigin,
      error: inventory.error ?? null,
      errorKind: inventory.errorKind ?? null,
    };
  } catch (cause) {
    console.warn('[settings/plugins] switch unavailable', cause);
    return {
      entries: [],
      offEntries: [],
      offSenderSummary: [],
      gatewayBaseUrl: '',
      hubOrigin,
      ...pluginSwitchReadFailure(cause),
      error: 'plugin_state_unavailable',
      errorKind: null,
    };
  }
};
