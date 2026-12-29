// Shared channel data sources for the flow editor's channel-aware nodes
// (Channel Trigger + Channel output). Centralises the gateway/hub fetches so
// both config panels read the SAME dropdown data and we don't fan out duplicate
// `channels.status` / identity requests per node.
//
// Three sources:
//  • plugins     — `channels.plugins.list` (which channels exist)
//  • accounts    — `channels.status` → channelAccounts[channel] (linked sender accounts)
//  • identities  — GET /api/channels/identities (users who linked a channel to their hub account)
//
// All are lazy + cached for the session; callers invoke the `ensure*` loaders
// (typically from a `$effect`) and read via the accessor functions, which stay
// reactive because the backing store is `$state`.

import { sendRequest } from '$lib/services/gateway.svelte';
import { conn } from '$lib/state/gateway';
import { gatewayMethodAllowed } from '$lib/services/gateway/platform-admin-methods';
import { isChannelOff, pluginNavState } from '$lib/state/plugin-nav.svelte';

export type ChannelPlugin = { id: string; label: string };
export type ChannelAccount = {
  accountId: string;
  label: string;
  isDefault: boolean;
  /** The actually-linked phone/identity (phone-based channels), for display. */
  phone?: string;
  linked: boolean;
  connected: boolean;
};
export type RegisteredIdentity = {
  id: string;
  channel: string;
  to: string;
  label: string;
  verified: boolean;
};

const FALLBACK_PLUGINS: ChannelPlugin[] = [
  { id: 'whatsapp', label: 'WhatsApp' },
  { id: 'telegram', label: 'Telegram' },
  { id: 'discord', label: 'Discord' },
];

const store = $state({
  scope: '',
  plugins: FALLBACK_PLUGINS as ChannelPlugin[],
  pluginsLoaded: false,
  accountsByChannel: {} as Record<string, ChannelAccount[]>,
  defaultByChannel: {} as Record<string, string>,
  statusLoaded: false,
  identities: [] as RegisteredIdentity[],
  identitiesLoaded: false,
});

function scopeKey() {
  return JSON.stringify(pluginNavState.scope);
}

function resetForScope(): string {
  const scope = scopeKey();
  if (store.scope === scope) return scope;
  store.scope = scope;
  store.plugins = FALLBACK_PLUGINS;
  store.pluginsLoaded = false;
  store.accountsByChannel = {};
  store.defaultByChannel = {};
  store.statusLoaded = false;
  store.identities = [];
  store.identitiesLoaded = false;
  return scope;
}

// ── Plugins ──────────────────────────────────────────────────────────────────
export function channelPlugins(): ChannelPlugin[] {
  const list = store.scope === scopeKey() ? store.plugins : FALLBACK_PLUGINS;
  return list.filter((plugin) => !isChannelOff(plugin.id));
}

export async function ensureChannelPlugins(): Promise<void> {
  const scope = resetForScope();
  if (store.pluginsLoaded || !conn.connected) return;
  // Spec 045: gateway admin; skipped, not failed, for everyone else.
  if (!gatewayMethodAllowed('channels.plugins.list')) return;
  try {
    const res = (await sendRequest('channels.plugins.list', {})) as {
      plugins?: { channelType?: string; pluginId?: string; label?: string }[];
    } | null;
    if (scopeKey() !== scope) return;
    const items = (res?.plugins ?? [])
      .map((p) => ({
        id: p.channelType ?? p.pluginId ?? '',
        label: p.label ?? p.channelType ?? p.pluginId ?? '',
      }))
      .filter((c) => c.id);
    if (items.length > 0) store.plugins = items;
    store.pluginsLoaded = true;
  } catch {
    // keep fallback list; allow a later retry
  }
}

// ── Accounts (from channels.status) ──────────────────────────────────────────
interface AccountSnapshot {
  accountId?: string;
  name?: string;
  self?: { e164?: string | null; jid?: string | null } | null;
  linked?: boolean;
  connected?: boolean;
}

export async function ensureChannelStatus(): Promise<void> {
  const scope = resetForScope();
  if (store.statusLoaded || !conn.connected) return;
  try {
    const res = (await sendRequest('channels.status', {})) as {
      channelAccounts?: Record<string, AccountSnapshot[]>;
      channelDefaultAccountId?: Record<string, string>;
    } | null;
    if (scopeKey() !== scope) return;
    const byChannel: Record<string, ChannelAccount[]> = {};
    const defaults = res?.channelDefaultAccountId ?? {};
    for (const [channel, accounts] of Object.entries(res?.channelAccounts ?? {})) {
      byChannel[channel] = (accounts ?? [])
        .filter((a) => a && a.accountId)
        .map((a) => ({
          accountId: a.accountId!,
          label: a.name?.trim() || a.accountId!,
          isDefault: a.accountId === defaults[channel],
          phone: a.self?.e164 ?? a.self?.jid ?? undefined,
          linked: a.linked !== false,
          connected: a.connected === true,
        }));
    }
    store.accountsByChannel = byChannel;
    store.defaultByChannel = defaults;
    store.statusLoaded = true;
  } catch {
    // gateway may lack channels.status — accounts stay empty, UI falls back
  }
}

export function accountsFor(channel: string): ChannelAccount[] {
  if (isChannelOff(channel) || store.scope !== scopeKey()) return [];
  return store.accountsByChannel[channel] ?? [];
}

export function defaultAccountFor(channel: string): string | undefined {
  if (isChannelOff(channel) || store.scope !== scopeKey()) return undefined;
  return store.defaultByChannel[channel];
}

// ── Registered identities (user ↔ channel links) ─────────────────────────────
export async function ensureRegisteredIdentities(): Promise<void> {
  const scope = resetForScope();
  if (store.identitiesLoaded) return;
  try {
    const res = await fetch('/api/channels/identities');
    if (!res.ok) return;
    const body = (await res.json()) as {
      identities?: {
        id: string;
        channel: string;
        to: string;
        displayName?: string | null;
        verified?: boolean;
      }[];
    };
    if (scopeKey() !== scope) return;
    store.identities = (body.identities ?? []).map((i) => ({
      id: i.id,
      channel: i.channel,
      to: i.to,
      label: i.displayName?.trim() || i.to,
      verified: !!i.verified,
    }));
    store.identitiesLoaded = true;
  } catch {
    // leave empty; picker degrades to custom entry
  }
}

export function identitiesFor(channel: string): RegisteredIdentity[] {
  if (isChannelOff(channel) || store.scope !== scopeKey()) return [];
  return store.identities.filter((i) => i.channel === channel);
}
