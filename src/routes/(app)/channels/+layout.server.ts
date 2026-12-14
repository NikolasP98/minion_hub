import { googleWorkspaceAvailability } from '$server/services/google-workspace-policy';
import type { LayoutServerLoad } from './$types';
import { pluginsUiList } from '$lib/server/gateway-rpc';
import { isChannelPlugin } from '$lib/components/layout/sections';

export type ChannelEntry = {
  pluginId: string;
  title: string;
  description: string;
  icon?: string;
  status?: string;
};

// Enabled channel plugins for the acting org, resolved server-side so both the
// side-menu and the overview render without a hydration flash.
export const load: LayoutServerLoad = async ({ locals }) => {
  const orgId = locals?.orgId ?? locals?.tenantCtx?.tenantId;
  // The gateway is a remote dependency: when it's down, mid-restart, or missing its
  // plugin UI assets, this RPC rejects. Letting that escape 500s the ENTIRE /channels
  // subtree (it's a layout load), hiding the hub-native Gmail card too. Degrade to
  // "no gateway plugins" instead, and tell the page THAT it failed — not WHY.
  // The RPC's message can carry the gateway URL, internal hostnames, or auth
  // detail, so the cause stays in the server log; the client gets a boolean.
  let all: Awaited<ReturnType<typeof pluginsUiList>> = [];
  let gatewayUnavailable = false;
  try {
    all = await pluginsUiList(locals?.user?.supabaseId, orgId);
  } catch (e) {
    gatewayUnavailable = true;
    console.error('[channels] plugins.ui.list failed:', e);
  }
  const { gmail } = googleWorkspaceAvailability();
  const channels: ChannelEntry[] = all
    .filter(
      (e) =>
        e.slot === 'plugins.controlCenter' &&
        e.orgEnabled !== false &&
        (gmail || e.pluginId !== 'gmail') &&
        isChannelPlugin(e),
    )
    .map((e) => ({
      pluginId: e.pluginId,
      title: e.title,
      description: e.description,
      icon: e.icon,
      status: e.status,
    }));

  return { channels, gatewayUnavailable };
};
