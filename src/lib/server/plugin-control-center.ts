import { error } from '@sveltejs/kit';
import { orgPluginEntries } from './org-plugin-entries';

/**
 * Resolve a plugin control-center entry by pluginId, applying the per-org gate.
 * Shared by the generic `/plugins/[id]` route and the channels `/channels/[id]`
 * route so the 404 / org-disabled rules stay in one place.
 */
export async function loadPluginControlCenter(
  id: string,
  locals: App.Locals,
  origin: string,
) {
  const { entries, gatewayBaseUrl, orgId, gatewayId, buildChannel } = await orgPluginEntries(locals);
  const entry = entries.find((e) => e.slot === 'plugins.controlCenter' && e.pluginId === id);
  if (!entry) {
    error(404, `Plugin control center not found: ${id}`);
  }
  const pluginInventoryScope = orgId ? { orgId, gatewayId, buildChannel } : null;
  return { entry, gatewayBaseUrl, hubOrigin: origin, pluginInventoryScope };
}
