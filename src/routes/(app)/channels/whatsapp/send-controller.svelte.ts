import { SvelteMap } from 'svelte/reactivity';
import type { BubbleState } from '$lib/components/conversation/ConversationThread.svelte';
import type { LocalBubble } from './thread-merge';

/** The browser waits this long for `POST /api/messages/send` (T-B5). */
export const SEND_TIMEOUT_MS = 30_000;
/** While a pending bubble is younger than this, the thread is refetched every 3 s. */
export const PENDING_POLL_WINDOW_MS = 60_000;
export const PENDING_POLL_EVERY_MS = 3_000;

interface Target {
  accountId: string;
  /** Reply: the thread's chat ID. */
  chatId?: string;
  /** New chat: the number as typed, with its leading `+`. */
  to?: string;
}

interface Bubble extends LocalBubble {
  target: Target;
  /** The refusal's code (or a gateway refusal's reason) when the send failed. */
  failure: string | null;
  createdAt: number;
  inFlight: boolean;
}

type Settled = Exclude<BubbleState, 'pending'>;

/**
 * FR-07: what one HTTP answer means for a bubble. `wasUnconfirmed` is T-B7: a retry of a
 * not-confirmed bubble only ever learns the stored outcome; an error leaves it as it was.
 */
export function settleFromResponse(
  status: number,
  body: unknown,
  wasUnconfirmed: boolean,
): Settled {
  if (status === 200) return 'sent'; // T-B2
  if (status === 202) return 'unconfirmed'; // T-B4
  if (wasUnconfirmed) return 'unconfirmed'; // T-B7
  const hasCode = typeof (body as { code?: unknown } | null)?.code === 'string';
  if (hasCode || status < 500) return 'failed'; // T-B3, T-B10
  return 'unconfirmed'; // T-B11
}

/** `+digits` for a typed number, as the server stores the thread (FR-09). */
export function threadIdForNumber(typed: string): string {
  return `+${typed.replace(/\D/g, '')}`;
}

/** The code a failed answer carries: a gateway refusal's reason, or the route's code. */
export function failureOf(body: unknown): string | null {
  const b = body as { code?: unknown; reason?: unknown } | null;
  if (b?.code === 'refused' && typeof b.reason === 'string') return b.reason;
  return typeof b?.code === 'string' ? b.code : null;
}

export interface SendControllerDeps {
  fetch: typeof fetch;
  /** The build channel the page rendered with; the server answers 409 when it moved (m4). */
  buildChannel: () => 'dev' | 'prd';
  /** A 409 gateway_changed: the page says so and reloads its data. */
  onGatewayChanged: () => void;
  /** A 404 plugin_disabled: the organisation switched WhatsApp off, so the page closes. */
  onPluginOff?: () => void;
  /** The person's words for a failure code, shown under a failed bubble (m2). */
  noteFor?: (failure: string) => string | null;
  /** After any send settles: refetch list and thread with `cache-control: no-cache`. */
  onSettled: () => void;
  /** While a young pending bubble is shown: refetch the open thread. */
  onPoll: () => void;
  now?: () => number;
}

/**
 * The page's send state machine (spec 168 FR-07, T-B1…T-B11). It owns local bubbles keyed
 * by client ID; each bubble remembers its own (account, chat), so a scope change during a
 * send keeps the bubble in its own thread and the response settles it there.
 */
export class SendController {
  readonly bubbles = new SvelteMap<string, Bubble>();
  private poll: ReturnType<typeof setInterval> | undefined;
  private readonly now: () => number;

  constructor(private readonly deps: SendControllerDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** The local bubbles for one thread, in the shape `mergePageThread` takes. */
  bubblesFor(accountId: string, chatId: string): LocalBubble[] {
    return [...this.bubbles.values()]
      .filter((b) => b.accountId === accountId && b.chatId === chatId)
      .map((b) => ({
        ...b,
        note: b.state === 'failed' && b.failure ? (this.deps.noteFor?.(b.failure) ?? null) : null,
      }));
  }

  get sending(): boolean {
    return [...this.bubbles.values()].some((b) => b.inFlight);
  }

  /** T-B1: submit creates a pending bubble with a new client ID and posts it. */
  send(target: Target, text: string): string {
    const clientId = crypto.randomUUID();
    const chatId = target.to !== undefined ? threadIdForNumber(target.to) : (target.chatId ?? '');
    this.bubbles.set(clientId, {
      clientId,
      accountId: target.accountId,
      chatId,
      content: text,
      occurredAt: new Date(this.now()).toISOString(),
      state: 'pending',
      target,
      failure: null,
      createdAt: this.now(),
      inFlight: false,
    });
    void this.post(clientId);
    return clientId;
  }

  /** T-B6 / T-B7: the same client ID again. */
  retry(clientId: string): void {
    const b = this.bubbles.get(clientId);
    if (!b || b.inFlight || (b.state !== 'failed' && b.state !== 'unconfirmed')) return;
    if (b.state === 'failed')
      this.bubbles.set(clientId, { ...b, state: 'pending', createdAt: this.now() });
    void this.post(clientId);
  }

  /** T-B8: after the warning, a new bubble with a new ID; the old one stays. */
  sendAgain(clientId: string): string | null {
    const b = this.bubbles.get(clientId);
    if (!b || b.state !== 'unconfirmed') return null;
    return this.send(b.target, b.content);
  }

  stop(): void {
    clearInterval(this.poll);
    this.poll = undefined;
  }

  private youngPending(): boolean {
    const now = this.now();
    return [...this.bubbles.values()].some(
      (b) => b.state === 'pending' && now - b.createdAt < PENDING_POLL_WINDOW_MS,
    );
  }

  private syncPolling(): void {
    if (this.youngPending()) {
      this.poll ??= setInterval(() => {
        if (this.youngPending()) this.deps.onPoll();
        else this.stop();
      }, PENDING_POLL_EVERY_MS);
    } else this.stop();
  }

  private async post(clientId: string): Promise<void> {
    const start = this.bubbles.get(clientId);
    if (!start) return;
    const wasUnconfirmed = start.state === 'unconfirmed';
    this.bubbles.set(clientId, { ...start, inFlight: true });
    this.syncPolling();
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), SEND_TIMEOUT_MS);
    let next: Settled;
    let failure: string | null = null;
    try {
      const res = await this.deps.fetch('/api/messages/send', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          channel: 'whatsapp',
          accountId: start.target.accountId,
          ...(start.target.to !== undefined
            ? { to: start.target.to }
            : { chatId: start.target.chatId }),
          text: start.content,
          clientId,
          buildChannel: this.deps.buildChannel(),
        }),
        signal: abort.signal,
      });
      const body: unknown = await res.json().catch(() => null);
      next = settleFromResponse(res.status, body, wasUnconfirmed);
      failure = next === 'failed' ? failureOf(body) : null;
      if (failure === 'gateway_changed') this.deps.onGatewayChanged();
      if (failure === 'plugin_disabled') this.deps.onPluginOff?.();
    } catch {
      next = 'unconfirmed'; // T-B5: no answer in 30 s, or the fetch rejected
    } finally {
      clearTimeout(timer);
    }
    const current = this.bubbles.get(clientId);
    if (current) this.bubbles.set(clientId, { ...current, state: next, failure, inFlight: false });
    this.syncPolling();
    this.deps.onSettled();
  }
}
