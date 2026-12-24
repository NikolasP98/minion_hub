import type { RealtimeChannel, SupabaseClient } from '@supabase/supabase-js';
import { supabaseBrowser } from '$lib/supabase/client';

export const MESSAGE_COMMITTED_EVENT = 'message.committed' as const;
export const MODULES_CHANGED_EVENT = 'modules.changed' as const;
export const PLUGINS_CHANGED_EVENT = 'plugins.changed' as const;

export type OrgRealtimeStatus =
  'CONNECTING' | 'SUBSCRIBED' | 'TIMED_OUT' | 'CLOSED' | 'CHANNEL_ERROR';

type EventHandler = (payload: unknown) => void;
type StatusHandler = (status: OrgRealtimeStatus, error?: Error) => void;

type BroadcastEnvelope = {
  event?: unknown;
  meta?: { id?: unknown };
  payload?: unknown;
};

type OrgChannelEntry = {
  connection?: { client: SupabaseClient; channel: RealtimeChannel };
  retry?: ReturnType<typeof setTimeout>;
  handlers: Map<string, Set<EventHandler>>;
  statusHandlers: Set<StatusHandler>;
  status: OrgRealtimeStatus;
  closed: boolean;
};

const channels = new Map<string, OrgChannelEntry>();
const leaving = new Map<string, Promise<unknown>>();
const JOIN_RETRY_MS = 5_000;

function dispatch(entry: OrgChannelEntry, envelope: BroadcastEnvelope): void {
  if (typeof envelope.event !== 'string') return;
  const handlers = entry.handlers.get(envelope.event);
  if (!handlers) return;
  let payload = envelope.payload;
  const deliveryId = envelope.meta?.id;
  // Supabase copies the delivery ID into the application payload of database
  // broadcasts. Remove only the copy that matches the transport metadata.
  if (
    typeof deliveryId === 'string' &&
    payload &&
    typeof payload === 'object' &&
    !Array.isArray(payload)
  ) {
    const { id, ...applicationPayload } = payload as Record<string, unknown>;
    if (id === deliveryId) payload = applicationPayload;
  }
  for (const handler of handlers) handler(payload);
}

function setStatus(entry: OrgChannelEntry, status: OrgRealtimeStatus, error?: Error): void {
  entry.status = status;
  for (const handler of entry.statusHandlers) handler(status, error);
}

function leaveOrgChannel(topic: string, entry: OrgChannelEntry): void {
  if (!entry.connection) return;
  const { client, channel } = entry.connection;
  entry.connection = undefined;
  const pending = client.removeChannel(channel).catch(() => {});
  leaving.set(topic, pending);
  void pending.then(() => {
    if (leaving.get(topic) === pending) leaving.delete(topic);
  });
}

function retryJoin(topic: string, entry: OrgChannelEntry): void {
  if (entry.closed || entry.retry !== undefined) return;
  entry.retry = setTimeout(() => {
    entry.retry = undefined;
    void joinOrgChannel(topic, entry);
  }, JOIN_RETRY_MS);
}

async function joinOrgChannel(topic: string, entry: OrgChannelEntry): Promise<void> {
  try {
    // The SDK reuses a channel with the same topic until its leave completes.
    const previous = leaving.get(topic);
    if (previous) await previous;
    if (entry.closed) return;
    const client = supabaseBrowser() as SupabaseClient;
    // Covers the SSR-restored session on first join. The SDK updates the token
    // on subsequent auth changes.
    await client.realtime.setAuth();
    if (entry.closed) return;
    const channel = client.channel(topic, { config: { private: true } });
    entry.connection = { client, channel };
    channel.on('broadcast', { event: '*' }, (envelope) => {
      if (entry.connection?.channel === channel) dispatch(entry, envelope);
    });
    channel.subscribe((status, error) => {
      if (entry.connection?.channel !== channel) return;
      // Supabase retries timeout/socket errors on the same channel. A terminal
      // close removes it from the client and needs a new join.
      if (status === 'CLOSED') {
        entry.connection = undefined;
        retryJoin(topic, entry);
      }
      setStatus(entry, status, error);
    });
  } catch (error) {
    if (entry.closed) return;
    leaveOrgChannel(topic, entry);
    setStatus(entry, 'CHANNEL_ERROR', error instanceof Error ? error : new Error(String(error)));
    retryJoin(topic, entry);
  }
}

function ensureOrgChannel(topic: string): OrgChannelEntry {
  const existing = channels.get(topic);
  if (existing) return existing;
  const entry: OrgChannelEntry = {
    handlers: new Map(),
    statusHandlers: new Set(),
    status: 'CONNECTING',
    closed: false,
  };
  channels.set(topic, entry);
  void joinOrgChannel(topic, entry);
  return entry;
}

function releaseOrgChannel(topic: string, entry: OrgChannelEntry): void {
  const hasHandlers = [...entry.handlers.values()].some((handlers) => handlers.size > 0);
  if (hasHandlers || entry.statusHandlers.size > 0) return;
  if (channels.get(topic) !== entry) return;
  entry.closed = true;
  channels.delete(topic);
  clearTimeout(entry.retry);
  leaveOrgChannel(topic, entry);
}

/**
 * Subscribe to one event on a private recipient topic.
 *
 * Surfaces in the same tab/org/profile share one authorization join.
 * The event is a change signal; callers still fetch canonical data through the
 * existing SvelteKit/API path, preserving RBAC and field masking.
 */
function subscribePrivateBroadcast(
  topic: string,
  event: string,
  handler: EventHandler,
  onStatus?: StatusHandler,
): () => void {
  if (!topic || !event) return () => {};
  const entry = ensureOrgChannel(topic);
  const handlers = entry.handlers.get(event) ?? new Set<EventHandler>();
  handlers.add(handler);
  entry.handlers.set(event, handlers);
  if (onStatus) {
    entry.statusHandlers.add(onStatus);
    onStatus(entry.status);
  }

  let active = true;
  return () => {
    if (!active) return;
    active = false;
    handlers.delete(handler);
    if (handlers.size === 0) entry.handlers.delete(event);
    if (onStatus) entry.statusHandlers.delete(onStatus);
    releaseOrgChannel(topic, entry);
  };
}

export function messageRealtimeTopic(orgId: string, profileId: string): string {
  return `org:${orgId}:crm-messages:v1:${profileId}`;
}

export function subscribeMessageCommitted(
  orgId: string,
  profileId: string,
  handler: () => void,
  onStatus?: StatusHandler,
): () => void {
  return subscribePrivateBroadcast(
    messageRealtimeTopic(orgId, profileId),
    MESSAGE_COMMITTED_EVENT,
    (payload) => {
      if (
        payload &&
        typeof payload === 'object' &&
        !Array.isArray(payload) &&
        Object.keys(payload).length === 0
      )
        handler();
    },
    onStatus,
  );
}

/**
 * A committed module switch in this org (spec 163). A hint, never
 * authorization: hide module-owned content, then recheck through the
 * authorized load. Shares the recipient topic and join with messages.
 */
export function subscribeModulesChanged(
  orgId: string,
  profileId: string,
  handler: () => void,
  onStatus?: StatusHandler,
): () => void {
  return subscribePrivateBroadcast(
    messageRealtimeTopic(orgId, profileId),
    MODULES_CHANGED_EVENT,
    (payload) => {
      if ((payload as { version?: unknown } | null)?.version === 1) handler();
    },
    onStatus,
  );
}

export function subscribePluginsChanged(
  orgId: string,
  profileId: string,
  handler: () => void,
  onResubscribe: () => void,
): () => void {
  let subscribed = false;
  return subscribePrivateBroadcast(
    messageRealtimeTopic(orgId, profileId),
    PLUGINS_CHANGED_EVENT,
    (payload) => {
      if (
        (payload as { version?: unknown } | null)?.version === 1 &&
        Object.keys(payload as object).length === 1
      )
        handler();
    },
    (status) => {
      if (status !== 'SUBSCRIBED') return;
      if (subscribed) onResubscribe();
      subscribed = true;
    },
  );
}

/** Disconnect all org channels, primarily for logout/test cleanup. */
export function disconnectOrgRealtime(): void {
  for (const [topic, entry] of channels) {
    entry.handlers.clear();
    entry.statusHandlers.clear();
    releaseOrgChannel(topic, entry);
  }
}
