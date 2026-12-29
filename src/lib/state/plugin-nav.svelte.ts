import { pluginForChannel, WHATSAPP_INBOX_KINDS } from '$lib/plugins/channel-plugin';
import { browser } from '$app/environment';
import type { PluginUiManifestOccupant } from '$lib/plugins/plugin-types';

export type PluginBuildChannel = 'prd' | 'dev';
export type PluginNavScope = {
  orgId: string;
  buildChannel: PluginBuildChannel;
  gatewayId: string | null;
};

type Audience = { crmView: boolean; simulation: boolean; viewer?: string | null };
type RefreshReason = 'deliberate' | 'background' | 'initial';
type InventoryResponse = Omit<PluginNavScope, 'orgId'> & {
  orgId: string | null;
  entries: PluginUiManifestOccupant[];
  off: string[] | null;
  error?: string;
};

type InventoryRead = { promise: Promise<void>; dirty: boolean };
const retrySchedule = [2_000, 5_000, 15_000, 60_000];
let audience: Audience = { crmView: false, simulation: false };
let generation = 0;
let pending: InventoryRead | undefined;
let retry: ReturnType<typeof setTimeout> | undefined;
let failures = 0;
let firstPaintUnknown = false;
let inboxOwner: string | null = null;
let inboxGateway: string | null = null;

export const MODULES_QUERY_KEY = (orgId: string | null) => ['modules', orgId] as const;

export const pluginNavState = $state<{
  scope: PluginNavScope | null;
  entries: PluginUiManifestOccupant[];
  off: readonly string[] | null;
  controlCenters: PluginUiManifestOccupant[];
  settingsByPluginId: Record<string, PluginUiManifestOccupant>;
  enabledByPluginId: Record<string, boolean>;
  moduleFlags: Record<string, boolean>;
  loaded: boolean;
  error: string | null;
  /** Inbox data is per view: counts changes of viewer, organization, gateway or build channel. */
  inboxView: number;
}>({
  scope: null,
  entries: [],
  off: null,
  controlCenters: [],
  settingsByPluginId: {},
  enabledByPluginId: {},
  moduleFlags: {},
  loaded: false,
  error: null,
  inboxView: 0,
});

export const isPluginOff = (id: string) => pluginNavState.off?.includes(id) ?? true;

export function isChannelOff(channel: string): boolean {
  const plugin = pluginForChannel(channel);
  return plugin !== undefined && isPluginOff(plugin);
}

/** Off, or no gateway for this view. `null` while unknown: the server decided what it sent. */
export const whatsappInboxOff = () =>
  pluginNavState.off &&
  (pluginNavState.scope?.gatewayId == null || pluginNavState.off.includes('whatsapp'));

export const isInboxKindHidden = (kind: string) =>
  WHATSAPP_INBOX_KINDS.includes(kind) && whatsappInboxOff() === true;

/** A failed switch read names no gateway. That is the same view until a different one is known. */
function syncInboxView(): void {
  const { scope, off } = pluginNavState;
  const owner = scope && JSON.stringify([audience.viewer, scope.orgId, scope.buildChannel]);
  const gateway = scope && (scope.gatewayId ?? (off ? 'none' : null));
  const sameOwner = owner === inboxOwner;
  // From no view to a first one nothing older can be on screen.
  if (inboxOwner && (!sameOwner || (gateway && inboxGateway && gateway !== inboxGateway)))
    pluginNavState.inboxView++;
  inboxGateway = gateway ?? (sameOwner ? inboxGateway : null);
  inboxOwner = owner;
}

export function samePluginScope(a: PluginNavScope | null, b: PluginNavScope | null): boolean {
  return (
    a?.orgId === b?.orgId && a?.buildChannel === b?.buildChannel && a?.gatewayId === b?.gatewayId
  );
}

function clearRetry(): void {
  clearTimeout(retry);
  retry = undefined;
}

function applyInventory(entries: PluginUiManifestOccupant[]): void {
  const off = pluginNavState.off;
  const visible = off === null ? [] : entries.filter((entry) => !off.includes(entry.pluginId));
  pluginNavState.entries = visible;
  pluginNavState.controlCenters = visible.filter((entry) => entry.slot === 'plugins.controlCenter');
  pluginNavState.settingsByPluginId = Object.fromEntries(
    visible
      .filter((entry) => entry.slot === 'settings.plugins')
      .map((entry) => [entry.pluginId, entry]),
  );
  pluginNavState.enabledByPluginId = {
    ...pluginNavState.moduleFlags,
    ...Object.fromEntries((off ?? []).map((id) => [id, false])),
  };
}

export function setModuleEnabled(moduleId: string, enabled: boolean): void {
  pluginNavState.moduleFlags = { ...pluginNavState.moduleFlags, [moduleId]: enabled };
  applyInventory(pluginNavState.entries);
}

export function resetPluginNav(): void {
  if (!browser) return;
  clearPluginNav();
  syncInboxView();
}

function clearPluginNav(): void {
  generation++;
  pending = undefined;
  clearRetry();
  firstPaintUnknown = false;
  failures = 0;
  pluginNavState.scope = null;
  pluginNavState.off = null;
  pluginNavState.moduleFlags = {};
  pluginNavState.loaded = false;
  pluginNavState.error = null;
  applyInventory([]);
}

export function seedPluginNav(
  scope: PluginNavScope | null,
  off: readonly string[] | null,
  nextAudience: Audience,
  moduleFlags?: Record<string, boolean>,
): void {
  if (!browser) return;
  const simulationChanged = audience.simulation !== nextAudience.simulation;
  audience = nextAudience;
  if (!samePluginScope(pluginNavState.scope, scope) || simulationChanged) {
    clearPluginNav();
    pluginNavState.scope = scope;
    pluginNavState.off = off === null ? null : [...new Set(off)].sort();
    firstPaintUnknown = off === null;
  }
  syncInboxView();
  if (moduleFlags) pluginNavState.moduleFlags = { ...moduleFlags };
  applyInventory(pluginNavState.entries);
}

function scheduleRetry(owner: number): void {
  if (audience.simulation || (!audience.crmView && !firstPaintUnknown)) return;
  clearRetry();
  const wait = retrySchedule[Math.min(failures++, retrySchedule.length - 1)];
  retry = setTimeout(() => {
    retry = undefined;
    if (generation === owner) void refreshPluginNav(audience.crmView ? 'background' : 'initial');
  }, wait);
}

async function readInventory(owner: number, scope: PluginNavScope): Promise<void> {
  try {
    const res = await fetch('/api/plugins/ui-list', {
      credentials: 'same-origin',
      cache: 'no-store',
    });
    if (!res.ok) throw new Error('plugin_state_unavailable');
    const data = (await res.json()) as InventoryResponse;
    if (generation !== owner) return;
    if (data.orgId !== scope.orgId) {
      resetPluginNav();
      return;
    }
    const nextScope = {
      orgId: scope.orgId,
      gatewayId: data.gatewayId,
      buildChannel: data.buildChannel,
    };
    const sameTarget = samePluginScope(pluginNavState.scope, nextScope);
    if (!sameTarget) {
      pluginNavState.scope = nextScope;
      pluginNavState.off = null;
      applyInventory([]);
    }
    if (data.off !== null) {
      const sorted = [...new Set(data.off)].sort();
      if (
        pluginNavState.off?.length !== sorted.length ||
        sorted.some((id, i) => id !== pluginNavState.off?.[i])
      ) {
        pluginNavState.off = sorted;
      }
      firstPaintUnknown = false;
    }
    syncInboxView();
    if (!data.error) applyInventory(data.entries);
    else if (data.off !== null) applyInventory(pluginNavState.entries);
    pluginNavState.error = data.error ?? null;
    if (data.off === null || data.error) scheduleRetry(owner);
    else {
      clearRetry();
      failures = 0;
    }
  } catch {
    if (generation !== owner) return;
    pluginNavState.error = 'plugin_state_unavailable';
    scheduleRetry(owner);
  } finally {
    if (generation === owner) pluginNavState.loaded = true;
  }
}

/** Callers may coalesce, but a hint received in flight always gets a fresh read. */
export function refreshPluginNav(reason: RefreshReason = 'deliberate'): Promise<void> {
  if (
    !browser ||
    !pluginNavState.scope ||
    audience.simulation ||
    (reason === 'background' && !audience.crmView)
  )
    return Promise.resolve();
  clearRetry();
  if (pending) {
    pending.dirty = true;
    return pending.promise;
  }
  const owner = generation;
  const request: InventoryRead = { promise: Promise.resolve(), dirty: false };
  pending = request;
  request.promise = (async () => {
    do {
      request.dirty = false;
      const scope = pluginNavState.scope;
      if (!scope) break;
      await readInventory(owner, scope);
    } while (generation === owner && request.dirty);
    if (pending === request) pending = undefined;
  })();
  return request.promise;
}

export async function refreshPluginsForBuildChannel(
  buildChannel: PluginBuildChannel,
): Promise<void> {
  const scope = pluginNavState.scope;
  if (!scope || audience.simulation) return;
  const moduleFlags = $state.snapshot(pluginNavState.moduleFlags);
  seedPluginNav({ ...scope, buildChannel, gatewayId: null }, null, audience, moduleFlags);
  await refreshPluginNav();
}
