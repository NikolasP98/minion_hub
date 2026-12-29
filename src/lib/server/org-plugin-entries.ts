import type { PluginUiManifestOccupant } from '$lib/plugins/plugin-types';
import { getCoreCtx } from '$server/auth/core-ctx';
import { currentBuildChannel } from '$server/gateway-channel';
import { resolveOrgChannelTarget } from '$server/services/gateway-lease.service';
import type { GatewayChannel } from '$server/services/gateway.pg.service';
import { listOffPluginIds } from '$server/services/plugin-org.service';
import {
  gatewayCallToInstance,
  getGatewayHttpUrl,
  isHiddenPluginId,
  pluginsUiList,
  toHttpUrl,
} from './gateway-rpc';

type Inventory =
  | PluginUiManifestOccupant[]
  | {
      entries?: PluginUiManifestOccupant[];
      occupants?: PluginUiManifestOccupant[];
    };

export type OffPluginEntry = Pick<
  PluginUiManifestOccupant,
  'pluginId' | 'title' | 'description' | 'icon'
> & {
  orgEnabled: false;
};

function classifyInventoryError(cause: unknown) {
  const message = cause instanceof Error ? cause.message : String(cause);
  if (/origin not allowed/i.test(message)) return 'originNotAllowed' as const;
  if (/ECONN|fetch failed|timeout|gateway .* unreachable/i.test(message))
    return 'unreachable' as const;
  return 'other' as const;
}

class PluginSwitchReadError extends Error {
  constructor(
    readonly orgId: string | null,
    readonly gatewayId: string | null,
    readonly buildChannel: GatewayChannel,
    cause: unknown,
  ) {
    super('plugin_state_unavailable', { cause });
  }
}

export function pluginSwitchReadFailure(cause: unknown) {
  if (cause instanceof PluginSwitchReadError) {
    return { orgId: cause.orgId, gatewayId: cause.gatewayId, buildChannel: cause.buildChannel };
  }
  return { orgId: null, gatewayId: null, buildChannel: currentBuildChannel() };
}

export async function orgPluginEntries(locals: App.Locals) {
  const buildChannel = currentBuildChannel();
  let orgId = locals.tenantCtx?.tenantId ?? locals.orgId ?? null;
  let gatewayId: string | null = null;
  let readInventory: () => Promise<[Inventory, string]>;
  let off: string[];
  const entries: PluginUiManifestOccupant[] = [];
  const hiddenEntries = new Map<string, OffPluginEntry>();
  try {
    const ctx = await getCoreCtx(locals);
    if (!ctx)
      return {
        entries,
        offEntries: [],
        off: [],
        orgId: null,
        gatewayId,
        buildChannel,
        gatewayBaseUrl: '',
      };
    orgId = ctx.tenantId;
    const target = await resolveOrgChannelTarget(ctx.tenantId, buildChannel);
    gatewayId = target?.gatewayId ?? null;
    off = target ? await listOffPluginIds(ctx, target.gatewayId) : [];
    if (target) {
      readInventory = async () => [
        await gatewayCallToInstance<Inventory>(target.url, target.token, 'plugins.ui.list', {
          orgId: ctx.tenantId,
        }),
        toHttpUrl(target.url).replace(/\/+$/, ''),
      ];
    } else {
      readInventory = () =>
        Promise.all([pluginsUiList(locals.user?.supabaseId, ctx.tenantId), getGatewayHttpUrl()]);
    }
  } catch (cause) {
    throw new PluginSwitchReadError(orgId, gatewayId, buildChannel, cause);
  }

  try {
    const [inventory, gatewayBaseUrl] = await readInventory();
    const raw = Array.isArray(inventory)
      ? inventory
      : (inventory?.entries ?? inventory?.occupants ?? []);
    const disabled = new Set(off);
    for (const entry of raw) {
      if (
        isHiddenPluginId(entry.pluginId) ||
        entry.enabled === false ||
        entry.status === 'disabled'
      )
        continue;
      if (disabled.has(entry.pluginId)) {
        const { pluginId, title, description, icon } = entry;
        if (entry.slot === 'settings.plugins' || !hiddenEntries.has(pluginId)) {
          hiddenEntries.set(pluginId, {
            pluginId,
            title,
            description,
            ...(icon && icon !== pluginId ? { icon } : {}),
            orgEnabled: false,
          });
        }
      } else {
        entries.push({ ...entry, orgEnabled: true });
      }
    }
    return {
      entries,
      offEntries: [...hiddenEntries.values()],
      off,
      orgId,
      gatewayId,
      buildChannel,
      gatewayBaseUrl,
    };
  } catch (cause) {
    console.warn('[org-plugin-entries] inventory unavailable', cause);
    return {
      entries: [],
      offEntries: [],
      off,
      orgId,
      gatewayId,
      buildChannel,
      gatewayBaseUrl: '',
      error: 'plugin_inventory_unavailable' as const,
      errorKind: classifyInventoryError(cause),
    };
  }
}
