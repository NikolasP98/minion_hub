import type {
  BubbleState,
  ThreadMessage,
} from '$lib/components/conversation/ConversationThread.svelte';

/** A `view=thread&scope=whatsapp` row (contract 1). */
export interface ServerThreadRow {
  clientId: string;
  direction: 'inbound' | 'outbound';
  content: string | null;
  occurredAt: number | null;
  accountId: string;
  senderName: string | null;
  sendState: 'sent' | 'unknown' | 'refused' | 'pending' | null;
}

/** A bubble the page created for a send, before or after the server has a row for it. */
export interface LocalBubble {
  clientId: string;
  accountId: string;
  chatId: string;
  content: string;
  occurredAt: string;
  state: BubbleState;
  /** Why a failed send was refused, in the person's words. */
  note?: string | null;
}

/** The server's stored state as a bubble state (T-B9): `unknown` is shown as `unconfirmed`. */
export function serverBubbleState(row: ServerThreadRow): BubbleState | null {
  if (row.direction === 'inbound') return null;
  if (row.sendState === 'unknown' || row.sendState === 'pending') return 'unconfirmed';
  if (row.sendState === 'refused') return 'failed';
  return 'sent';
}

/**
 * FR-07 precedence: a terminal local state (`sent`, `failed`) is never replaced by a
 * server row; a local `pending` or `unconfirmed` takes the row's state.
 */
function mergedState(local: BubbleState, server: BubbleState | null): BubbleState | null {
  if (local === 'sent' || local === 'failed') return local;
  return server ?? local;
}

const iso = (ms: number | null) => new Date(ms ?? 0).toISOString();

/**
 * The page's own merge (plan, "Thread merge"): the server rows plus EVERY local bubble that
 * has no server row of the same client ID, whatever its state. Unlike the dock's helper it
 * keeps `unconfirmed` and `sent` bubbles, so a `recorded: false` send never disappears.
 * Oldest first.
 */
export function mergePageThread(server: ServerThreadRow[], local: LocalBubble[]): ThreadMessage[] {
  const locals = new Map(local.map((b) => [b.clientId, b]));
  const merged: ThreadMessage[] = server.map((row) => {
    const mine = locals.get(row.clientId);
    locals.delete(row.clientId);
    const server = serverBubbleState(row);
    return {
      clientId: row.clientId,
      direction: row.direction,
      content: row.content ?? '',
      occurredAt: iso(row.occurredAt),
      accountId: row.accountId,
      senderName: row.senderName,
      state: mine ? mergedState(mine.state, server) : server,
      note: mine?.note ?? null,
      local: false,
    };
  });
  for (const b of locals.values())
    merged.push({
      clientId: b.clientId,
      direction: 'outbound',
      content: b.content,
      occurredAt: b.occurredAt,
      accountId: b.accountId,
      senderName: null,
      state: b.state,
      note: b.note ?? null,
      local: true,
    });
  return merged.sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt));
}
