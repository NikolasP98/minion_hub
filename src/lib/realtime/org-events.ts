import type { RealtimeChannel, SupabaseClient } from '@supabase/supabase-js';
import { supabaseBrowser } from '$lib/supabase/client';

export const MESSAGE_COMMITTED_EVENT = 'message.committed' as const;

export type MessageCommittedEvent = {
  version: 1;
  id: string;
  clientId: string;
  channel: string;
  accountId: string | null;
  chatId: string | null;
  direction: 'inbound' | 'outbound';
  occurredAt: string;
};

export type OrgRealtimeStatus =
  'CONNECTING' | 'SUBSCRIBED' | 'TIMED_OUT' | 'CLOSED' | 'CHANNEL_ERROR';

type EventHandler = (payload: unknown) => void;
type StatusHandler = (status: OrgRealtimeStatus, error?: Error) => void;

type BroadcastEnvelope = {
  event?: unknown;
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

const orgChannels = new Map<string, OrgChannelEntry>();
const leaving = new Map<string, Promise<unknown>>();
const JOIN_RETRY_MS = 5_000;

export function orgRealtimeTopic(orgId: string): string {
  return `org:${orgId}:events`;
}

function dispatch(entry: OrgChannelEntry, envelope: BroadcastEnvelope): void {
  if (typeof envelope.event !== 'string') return;
  const handlers = entry.handlers.get(envelope.event);
  if (!handlers) return;
  for (const handler of handlers) handler(envelope.payload);
}

function setStatus(entry: OrgChannelEntry, status: OrgRealtimeStatus, error?: Error): void {
  entry.status = status;
  for (const handler of entry.statusHandlers) handler(status, error);
}

function leaveOrgChannel(orgId: string, entry: OrgChannelEntry): void {
  if (!entry.connection) return;
  const { client, channel } = entry.connection;
  entry.connection = undefined;
  const pending = client.removeChannel(channel).catch(() => {});
  leaving.set(orgId, pending);
  void pending.then(() => {
    if (leaving.get(orgId) === pending) leaving.delete(orgId);
  });
}

function retryJoin(orgId: string, entry: OrgChannelEntry): void {
  if (entry.closed || entry.retry !== undefined) return;
  entry.retry = setTimeout(() => {
    entry.retry = undefined;
    void joinOrgChannel(orgId, entry);
  }, JOIN_RETRY_MS);
}

async function joinOrgChannel(orgId: string, entry: OrgChannelEntry): Promise<void> {
  try {
    // The SDK reuses a channel with the same topic until its leave completes.
    const previous = leaving.get(orgId);
    if (previous) await previous;
    if (entry.closed) return;
    const client = supabaseBrowser() as SupabaseClient;
    // Covers the SSR-restored session on first join. The SDK updates the token
    // on subsequent auth changes.
    await client.realtime.setAuth();
    if (entry.closed) return;
    // TODO(handoff): replace the membership-only message IDs with an inbox-scoped,
    // ID-free signal. See meta: proposals/2026-12-08-whatsapp-persistent-hub-inbox.md (slice 2).
    const channel = client.channel(orgRealtimeTopic(orgId), { config: { private: true } });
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
        retryJoin(orgId, entry);
      }
      setStatus(entry, status, error);
    });
  } catch (error) {
    if (entry.closed) return;
    leaveOrgChannel(orgId, entry);
    setStatus(entry, 'CHANNEL_ERROR', error instanceof Error ? error : new Error(String(error)));
    retryJoin(orgId, entry);
  }
}

function ensureOrgChannel(orgId: string): OrgChannelEntry {
  const existing = orgChannels.get(orgId);
  if (existing) return existing;
  const entry: OrgChannelEntry = {
    handlers: new Map(),
    statusHandlers: new Set(),
    status: 'CONNECTING',
    closed: false,
  };
  orgChannels.set(orgId, entry);
  void joinOrgChannel(orgId, entry);
  return entry;
}

function releaseOrgChannel(orgId: string, entry: OrgChannelEntry): void {
  const hasHandlers = [...entry.handlers.values()].some((handlers) => handlers.size > 0);
  if (hasHandlers || entry.statusHandlers.size > 0) return;
  if (orgChannels.get(orgId) !== entry) return;
  entry.closed = true;
  orgChannels.delete(orgId);
  clearTimeout(entry.retry);
  leaveOrgChannel(orgId, entry);
}

/**
 * Subscribe to one event on the org's shared private channel.
 *
 * Components in the same tab/org share one channel and one authorization join.
 * The event is a change signal; callers still fetch canonical data through the
 * existing SvelteKit/API path, preserving RBAC and field masking.
 */
export function subscribeOrgBroadcast(
  orgId: string,
  event: string,
  handler: EventHandler,
  onStatus?: StatusHandler,
): () => void {
  if (!orgId || !event) return () => {};
  const entry = ensureOrgChannel(orgId);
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
    releaseOrgChannel(orgId, entry);
  };
}

export function isMessageCommittedEvent(payload: unknown): payload is MessageCommittedEvent {
  if (!payload || typeof payload !== 'object') return false;
  const event = payload as Partial<MessageCommittedEvent>;
  return (
    event.version === 1 &&
    typeof event.id === 'string' &&
    typeof event.clientId === 'string' &&
    typeof event.channel === 'string' &&
    (event.chatId === null || typeof event.chatId === 'string') &&
    (event.direction === 'inbound' || event.direction === 'outbound') &&
    typeof event.occurredAt === 'string'
  );
}

export function subscribeMessageCommitted(
  orgId: string,
  handler: (payload: MessageCommittedEvent) => void,
  onStatus?: StatusHandler,
): () => void {
  return subscribeOrgBroadcast(
    orgId,
    MESSAGE_COMMITTED_EVENT,
    (payload) => {
      if (isMessageCommittedEvent(payload)) handler(payload);
    },
    onStatus,
  );
}

/** Disconnect all org channels, primarily for logout/test cleanup. */
export function disconnectOrgRealtime(): void {
  for (const [orgId, entry] of orgChannels) {
    entry.handlers.clear();
    entry.statusHandlers.clear();
    releaseOrgChannel(orgId, entry);
  }
}
