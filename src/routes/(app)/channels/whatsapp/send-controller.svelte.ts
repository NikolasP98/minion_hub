import type { SendReceipt } from '$lib/chat/off-send-receipts.svelte';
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

/** Where a send intent was made: one build channel's one gateway (item 118 review). */
export interface SendOrigin {
  buildChannel: 'dev' | 'prd';
  gatewayId: string;
  viewerKey?: string;
}

const sameOrigin = (a: SendOrigin, b: SendOrigin | null) =>
  b !== null &&
  a.buildChannel === b.buildChannel &&
  a.gatewayId === b.gatewayId &&
  a.viewerKey === b.viewerKey;

interface Bubble extends LocalBubble {
  target: Target;
  /** The intent belongs here: shown, retried and re-sent only on this channel and gateway. */
  origin: SendOrigin;
  /** The refusal's code (or a gateway refusal's reason) when the send failed. */
  failure: string | null;
  createdAt: number;
  epoch: number;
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

/**
 * The page-level control an answer carries, whatever the bubble's settlement: an Off
 * organisation or a moved build channel is acted on even for a not-confirmed retry.
 */
export function controlOf(
  status: number,
  body: unknown,
): 'plugin_disabled' | 'gateway_changed' | null {
  const code = (body as { code?: unknown } | null)?.code;
  if (status === 404 && code === 'plugin_disabled') return 'plugin_disabled';
  if (status === 409 && code === 'gateway_changed') return 'gateway_changed';
  return null;
}

/** The code a failed answer carries: a gateway refusal's reason, or the route's code. */
export function failureOf(body: unknown): string | null {
  const b = body as { code?: unknown; reason?: unknown } | null;
  if (b?.code === 'refused' && typeof b.reason === 'string') return b.reason;
  return typeof b?.code === 'string' ? b.code : null;
}

export interface SendControllerDeps {
  fetch: typeof fetch;
  /**
   * The build channel and gateway the page currently renders, or null without a gateway.
   * A send carries its own origin's build channel; the server answers 409 when it moved (m4).
   */
  origin: () => SendOrigin | null;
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
  private readonly offPending = new Set<string>();
  offReceipts = $state<SendReceipt[]>([]);
  readonly bubbles = new SvelteMap<string, Bubble>();
  private poll: ReturnType<typeof setInterval> | undefined;
  /** Closed: Off or teardown. No polling, no settle refresh, no new posts. */
  private closed = false;
  /** Bumped on close: an answer to a post from before it never acts on the page. */
  private epoch = 0;
  private readonly now: () => number;

  constructor(private readonly deps: SendControllerDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** The local bubbles for one thread, in the shape `mergePageThread` takes. */
  bubblesFor(accountId: string, chatId: string): LocalBubble[] {
    const here = this.deps.origin();
    return [...this.bubbles.values()]
      .filter((b) => b.accountId === accountId && b.chatId === chatId && sameOrigin(b.origin, here))
      .map((b) => ({
        ...b,
        note: b.state === 'failed' && b.failure ? (this.deps.noteFor?.(b.failure) ?? null) : null,
      }));
  }

  get sending(): boolean {
    const here = this.deps.origin();
    return [...this.bubbles.values()].some(
      (b) => b.inFlight && b.epoch === this.epoch && sameOrigin(b.origin, here),
    );
  }

  /** T-B1: submit creates a pending bubble with a new client ID and posts it. */
  send(target: Target, text: string): string | null {
    const origin = this.deps.origin();
    if (this.closed || !origin) return null;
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
      origin,
      failure: null,
      createdAt: this.now(),
      epoch: this.epoch,
      inFlight: false,
    });
    void this.post(clientId);
    return clientId;
  }

  /** T-B6 / T-B7: the same client ID again, only from the bubble's own channel and gateway. */
  retry(clientId: string): void {
    const b = this.bubbles.get(clientId);
    if (!b || b.inFlight || (b.state !== 'failed' && b.state !== 'unconfirmed')) return;
    if (this.closed || !sameOrigin(b.origin, this.deps.origin())) return;
    if (b.state === 'failed')
      this.bubbles.set(clientId, { ...b, state: 'pending', createdAt: this.now() });
    void this.post(clientId);
  }

  /** T-B8: after the warning, a new bubble with a new ID; the old one stays. */
  sendAgain(clientId: string): string | null {
    const b = this.bubbles.get(clientId);
    if (!b || b.state !== 'unconfirmed') return null;
    if (!sameOrigin(b.origin, this.deps.origin())) return null;
    return this.send(b.target, b.content);
  }

  stop(): void {
    clearInterval(this.poll);
    this.poll = undefined;
  }

  /** Off or teardown: stop the timer and keep any answer still in flight from re-arming it. */
  close(): void {
    this.closed = true;
    this.epoch++;
    this.offPending.clear();
    this.offReceipts = [];
    this.stop();
  }

  /** Stop new work and polling while the sends already in flight settle. */
  enterOff(): void {
    if (this.closed) return;
    this.closed = true;
    for (const [id, bubble] of this.bubbles) {
      if (bubble.inFlight && bubble.epoch === this.epoch) this.offPending.add(id);
    }
    this.stop();
  }

  /** The page stayed mounted after an Off reload (the switch was back on). */
  reopen(): void {
    this.closed = false;
  }

  private youngPending(): boolean {
    const now = this.now();
    const here = this.deps.origin();
    return [...this.bubbles.values()].some(
      (b) =>
        b.state === 'pending' &&
        b.epoch === this.epoch &&
        now - b.createdAt < PENDING_POLL_WINDOW_MS &&
        sameOrigin(b.origin, here),
    );
  }

  private syncPolling(): void {
    if (!this.closed && this.youngPending()) {
      this.poll ??= setInterval(() => {
        if (!this.closed && this.youngPending()) this.deps.onPoll();
        else this.stop();
      }, PENDING_POLL_EVERY_MS);
    } else this.stop();
  }

  private async post(clientId: string): Promise<void> {
    const start = this.bubbles.get(clientId);
    if (!start) return;
    const wasUnconfirmed = start.state === 'unconfirmed';
    const epoch = this.epoch;
    const live = () =>
      !this.closed && epoch === this.epoch && sameOrigin(start.origin, this.deps.origin());
    this.bubbles.set(clientId, { ...start, epoch, inFlight: true });
    this.syncPolling();
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), SEND_TIMEOUT_MS);
    let next: Settled;
    let failure: string | null = null;
    let control: ReturnType<typeof controlOf> = null;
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
          buildChannel: start.origin.buildChannel,
          gatewayId: start.origin.gatewayId,
        }),
        signal: abort.signal,
      });
      const body: unknown = await res.json().catch(() => null);
      next = settleFromResponse(res.status, body, wasUnconfirmed);
      failure = next === 'failed' ? failureOf(body) : null;
      control = controlOf(res.status, body);
      if (live() && control === 'gateway_changed') this.deps.onGatewayChanged();
      if (live() && control === 'plugin_disabled') this.deps.onPluginOff?.();
    } catch {
      next = 'unconfirmed'; // T-B5: no answer in 30 s, or the fetch rejected
    } finally {
      clearTimeout(timer);
    }
    if (this.offPending.delete(clientId)) {
      if (control !== 'plugin_disabled') {
        const receipt: SendReceipt =
          next === 'sent'
            ? { id: clientId, status: 'sent' }
            : next === 'failed'
              ? { id: clientId, status: 'not_sent', reason: failure ?? undefined }
              : { id: clientId, status: 'unknown' };
        this.offReceipts = [...this.offReceipts, receipt];
      }
      this.bubbles.delete(clientId);
      return;
    }
    const current = this.bubbles.get(clientId);
    if (current) this.bubbles.set(clientId, { ...current, state: next, failure, inFlight: false });
    if (!live()) return;
    this.syncPolling();
    this.deps.onSettled();
  }
}
