import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SendController,
  SEND_TIMEOUT_MS,
  settleFromResponse,
  type SendOrigin,
} from './send-controller.svelte';
import { mergePageThread, type ServerThreadRow } from './thread-merge';

const reply = { accountId: '51900000663', chatId: '+51911111111' };
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function respond(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status });
}

function setup(...answers: Array<Response | Error | 'hang' | Promise<Response>>) {
  const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
    const next = answers.shift() ?? respond(200, { outcome: 'accepted' });
    if (next === 'hang')
      return new Promise<Response>((_resolve, reject) =>
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))),
      );
    if (next instanceof Error) throw next;
    if (next instanceof Promise) return next;
    return next;
  });
  const onSettled = vi.fn();
  const onPoll = vi.fn();
  const onGatewayChanged = vi.fn();
  const onPluginOff = vi.fn();
  let origin: SendOrigin | null = { buildChannel: 'prd', gatewayId: 'gw-prd' };
  const setOrigin = (next: SendOrigin | null) => (origin = next);
  const c = new SendController({
    fetch: fetch as never,
    origin: () => origin,
    onGatewayChanged,
    onPluginOff,
    noteFor: (failure) => `note:${failure}`,
    onSettled,
    onPoll,
  });
  const state = (id: string) => c.bubbles.get(id)?.state;
  const body = (n: number) => JSON.parse(String(fetch.mock.calls[n][1]?.body));
  return { c, fetch, onSettled, onPoll, onGatewayChanged, onPluginOff, state, body, setOrigin };
}

const flush = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('page send controller (spec 168 FR-07)', () => {
  it('T-B1: submit makes a pending bubble with a UUID v4 client ID and posts the page body', async () => {
    const { c, state, body } = setup('hang');
    const id = c.send(reply, 'hola')!;
    expect(id).toMatch(UUID_V4);
    expect(state(id)).toBe('pending');
    await flush();
    expect(body(0)).toEqual({
      channel: 'whatsapp',
      ...reply,
      text: 'hola',
      clientId: id,
      buildChannel: 'prd',
      gatewayId: 'gw-prd',
    });
    c.stop();
  });

  it('T-B2: accepted → sent, and the list and thread are refetched', async () => {
    const { c, state, onSettled } = setup(respond(200, { outcome: 'accepted' }));
    const id = c.send(reply, 'hola')!;
    await flush();
    expect(state(id)).toBe('sent');
    expect(onSettled).toHaveBeenCalledTimes(1);
  });

  it('m2: a no_listener refusal carries its note on the failed bubble', async () => {
    const { c, onGatewayChanged } = setup(respond(422, { code: 'refused', reason: 'no_listener' }));
    c.send(reply, 'hola');
    await flush();
    const [b] = c.bubblesFor(reply.accountId, reply.chatId);
    expect(b).toMatchObject({ state: 'failed', note: 'note:no_listener' });
    expect(onGatewayChanged).not.toHaveBeenCalled();
  });

  it('m4: a 409 gateway_changed fails the bubble and tells the page the gateway changed', async () => {
    const { c, onGatewayChanged, onSettled } = setup(respond(409, { code: 'gateway_changed' }));
    c.send(reply, 'hola');
    await flush();
    const [b] = c.bubblesFor(reply.accountId, reply.chatId);
    expect(b).toMatchObject({ state: 'failed', note: 'note:gateway_changed' });
    expect(onGatewayChanged).toHaveBeenCalledTimes(1);
    expect(onSettled).toHaveBeenCalledTimes(1);
  });

  it('a 404 plugin_disabled fails the bubble and tells the page WhatsApp is off (owner rule)', async () => {
    const { c, onPluginOff, onGatewayChanged } = setup(respond(404, { code: 'plugin_disabled' }));
    c.send(reply, 'hola');
    await flush();
    const [b] = c.bubblesFor(reply.accountId, reply.chatId);
    expect(b).toMatchObject({ state: 'failed', note: 'note:plugin_disabled' });
    expect(onPluginOff).toHaveBeenCalledTimes(1);
    expect(onGatewayChanged).not.toHaveBeenCalled();
  });

  it('a sent bubble carries no note', async () => {
    const { c } = setup(respond(200, { outcome: 'accepted' }));
    c.send(reply, 'hola');
    await flush();
    expect(c.bubblesFor(reply.accountId, reply.chatId)[0].note).toBeNull();
  });

  it('T-B3: refused → failed', async () => {
    const { c, state } = setup(respond(422, { code: 'refused', reason: 'no_listener' }));
    const id = c.send(reply, 'hola')!;
    await flush();
    expect(state(id)).toBe('failed');
  });

  it('T-B4: unknown → unconfirmed', async () => {
    const { c, state } = setup(respond(202, { outcome: 'unknown' }));
    const id = c.send(reply, 'hola')!;
    await flush();
    expect(state(id)).toBe('unconfirmed');
  });

  it('T-B5: no answer within 30 s, or a rejected fetch → unconfirmed', async () => {
    const { c, state } = setup('hang', new TypeError('Failed to fetch'));
    const slow = c.send(reply, 'uno')!;
    await vi.advanceTimersByTimeAsync(SEND_TIMEOUT_MS - 1);
    expect(state(slow)).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    expect(state(slow)).toBe('unconfirmed');
    const offline = c.send(reply, 'dos')!;
    await flush();
    expect(state(offline)).toBe('unconfirmed');
  });

  it('T-B6: retry of failed goes pending with the same ID', async () => {
    const { c, state, body } = setup(respond(422, { code: 'refused' }), 'hang');
    const id = c.send(reply, 'hola')!;
    await flush();
    c.retry(id);
    expect(state(id)).toBe('pending');
    await flush();
    expect(body(1).clientId).toBe(id);
    c.stop();
  });

  it('T-B7: retry of unconfirmed takes the stored outcome; an error leaves it unconfirmed', async () => {
    const { c, state, body } = setup(
      respond(202, { outcome: 'unknown' }),
      respond(409, { code: 'client_id_conflict' }),
      respond(200, { outcome: 'accepted' }),
    );
    const id = c.send(reply, 'hola')!;
    await flush();
    c.retry(id);
    await flush();
    expect(state(id)).toBe('unconfirmed');
    c.retry(id);
    await flush();
    expect(state(id)).toBe('sent');
    expect([body(1).clientId, body(2).clientId]).toEqual([id, id]);
  });

  it('T-B8: send again keeps the old bubble and adds a new pending one with a new ID', async () => {
    const { c, state, body } = setup(respond(202, { outcome: 'unknown' }), 'hang');
    const id = c.send(reply, 'hola')!;
    await flush();
    const again = c.sendAgain(id)!;
    expect(again).not.toBe(id);
    expect(state(id)).toBe('unconfirmed');
    expect(state(again)).toBe('pending');
    await flush();
    expect(body(1)).toMatchObject({ text: 'hola', clientId: again, chatId: reply.chatId });
    c.stop();
  });

  it('T-B9: a thread read that returns the row decides a pending or unconfirmed bubble', () => {
    const row = (clientId: string, sendState: ServerThreadRow['sendState']): ServerThreadRow => ({
      clientId,
      direction: 'outbound',
      content: 'hola',
      occurredAt: Date.UTC(2026, 11, 10),
      accountId: reply.accountId,
      senderName: null,
      sendState,
    });
    const local = (clientId: string, state: 'pending' | 'unconfirmed') => ({
      clientId,
      accountId: reply.accountId,
      chatId: reply.chatId,
      content: 'hola',
      occurredAt: new Date(Date.UTC(2026, 11, 10)).toISOString(),
      state,
    });
    const merged = mergePageThread(
      [row('a', 'sent'), row('b', 'unknown'), row('c', 'sent')],
      [local('a', 'pending'), local('b', 'pending'), local('c', 'unconfirmed')],
    );
    expect(merged.map((m) => [m.clientId, m.state, m.local])).toEqual([
      ['a', 'sent', false],
      ['b', 'unconfirmed', false],
      ['c', 'sent', false],
    ]);
  });

  it('T-B10: an error code, or a 4xx without one, on a first attempt → failed', async () => {
    const { c, state } = setup(
      respond(503, { code: 'gateway_unavailable' }),
      respond(403, { error: 'Forbidden' }),
    );
    const a = c.send(reply, 'uno')!;
    await flush();
    const b = c.send(reply, 'dos')!;
    await flush();
    expect([state(a), state(b)]).toEqual(['failed', 'failed']);
  });

  it('T-B11: a 5xx without a code → unconfirmed', async () => {
    const { c, state } = setup(new Response('Internal Error', { status: 500 }));
    const id = c.send(reply, 'hola')!;
    await flush();
    expect(state(id)).toBe('unconfirmed');
    expect(settleFromResponse(502, null, false)).toBe('unconfirmed');
  });

  it('polls the thread every 3 s while a pending bubble is under 60 s old', async () => {
    const { c, onPoll } = setup('hang');
    c.send(reply, 'hola');
    await vi.advanceTimersByTimeAsync(9_000);
    expect(onPoll).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(30_000); // the 30 s timeout settles it
    const polls = onPoll.mock.calls.length;
    await vi.advanceTimersByTimeAsync(9_000);
    expect(onPoll.mock.calls.length).toBe(polls);
    c.stop();
  });

  it('a scope change during a send keeps the bubble in its own thread', async () => {
    const { c, state } = setup('hang');
    const id = c.send(reply, 'hola')!;
    const other = { accountId: '51900000111', chatId: '+51922222222' };
    expect(c.bubblesFor(other.accountId, other.chatId)).toEqual([]);
    await vi.advanceTimersByTimeAsync(SEND_TIMEOUT_MS);
    expect(state(id)).toBe('unconfirmed');
    expect(c.bubblesFor(reply.accountId, reply.chatId).map((b) => b.clientId)).toEqual([id]);
  });

  it('New chat posts `to` and files the bubble under +digits', async () => {
    const { c, body } = setup('hang');
    const id = c.send({ accountId: reply.accountId, to: '+51 911 111 111' }, 'hola')!;
    expect(c.bubblesFor(reply.accountId, '+51911111111').map((b) => b.clientId)).toEqual([id]);
    await flush();
    expect(body(0)).toMatchObject({ to: '+51 911 111 111' });
    expect(body(0).chatId).toBeUndefined();
    c.stop();
  });

  it('item 118: a bubble shows, retries and re-sends only on its own build channel and gateway', async () => {
    const { c, fetch, setOrigin, body } = setup(
      respond(422, { code: 'refused', reason: 'no_listener' }),
      respond(202, { outcome: 'unknown' }),
    );
    const failed = c.send(reply, 'uno')!;
    await flush();
    const unconfirmed = c.send(reply, 'dos')!;
    await flush();
    expect(c.bubblesFor(reply.accountId, reply.chatId)).toHaveLength(2);
    for (const elsewhere of [
      { buildChannel: 'dev', gatewayId: 'gw-dev' },
      { buildChannel: 'prd', gatewayId: 'gw-other' },
    ] as const) {
      setOrigin(elsewhere);
      expect(c.bubblesFor(reply.accountId, reply.chatId)).toEqual([]);
      c.retry(failed);
      c.retry(unconfirmed);
      expect(c.sendAgain(unconfirmed)).toBeNull();
      await flush();
      expect(fetch).toHaveBeenCalledTimes(2);
    }
    setOrigin(null); // no gateway: nothing is sent at all
    expect(c.send(reply, 'tres')).toBeNull();
    setOrigin({ buildChannel: 'prd', gatewayId: 'gw-prd' });
    expect(c.bubblesFor(reply.accountId, reply.chatId)).toHaveLength(2);
    c.retry(failed);
    await flush();
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(body(2)).toMatchObject({ clientId: failed, buildChannel: 'prd', gatewayId: 'gw-prd' });
  });

  it('item 118: an unconfirmed retry still acts on plugin_disabled and gateway_changed', async () => {
    const { c, state, onPluginOff, onGatewayChanged } = setup(
      respond(202, { outcome: 'unknown' }),
      respond(404, { code: 'plugin_disabled' }),
      respond(409, { code: 'gateway_changed' }),
    );
    const id = c.send(reply, 'hola')!;
    await flush();
    expect(state(id)).toBe('unconfirmed');
    c.retry(id);
    await flush();
    expect(state(id)).toBe('unconfirmed'); // T-B7: the bubble still only learns the stored outcome
    expect(onPluginOff).toHaveBeenCalledTimes(1);
    c.retry(id);
    await flush();
    expect(state(id)).toBe('unconfirmed');
    expect(onGatewayChanged).toHaveBeenCalledTimes(1);
  });

  it('item 118: after close an answer still in flight neither re-arms polling nor refreshes', async () => {
    const { c, state, onSettled, onPoll } = setup('hang');
    const id = c.send(reply, 'hola')!;
    await flush();
    c.close();
    await vi.advanceTimersByTimeAsync(SEND_TIMEOUT_MS + 10_000);
    expect(state(id)).toBe('unconfirmed');
    expect(onSettled).not.toHaveBeenCalled();
    expect(onPoll).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(c.send(reply, 'otra')).toBeNull();
    c.reopen(); // the Off reload kept the page: the switch was back on
    expect(c.send(reply, 'otra')).not.toBeNull();
    c.stop();
  });

  it('item 118 r2: a control answer landing after close, or after a reopen, never reaches the page', async () => {
    let answerOff!: (r: Response) => void;
    let answerMoved!: (r: Response) => void;
    const { c, state, onPluginOff, onGatewayChanged, onSettled, onPoll } = setup(
      new Promise<Response>((resolve) => (answerOff = resolve)),
      new Promise<Response>((resolve) => (answerMoved = resolve)),
    );
    const first = c.send(reply, 'uno')!;
    const second = c.send(reply, 'dos')!;
    await flush();
    c.close();
    answerOff(respond(404, { code: 'plugin_disabled' }));
    await flush();
    c.reopen(); // a post from before the close stays stale after the page reopens
    answerMoved(respond(409, { code: 'gateway_changed' }));
    await flush();
    expect(onPluginOff).not.toHaveBeenCalled();
    expect(onGatewayChanged).not.toHaveBeenCalled();
    expect(onSettled).not.toHaveBeenCalled();
    expect(onPoll).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0); // no poll re-armed by a stale answer
    // The bubbles still record what the server said.
    expect(state(first)).toBe('failed');
    expect(state(second)).toBe('failed');
  });

  it('item 118 r2: every post names its origin gateway, Send again and an unseen retry included', async () => {
    const { c, body } = setup(
      respond(202, { outcome: 'unknown' }),
      respond(202, { outcome: 'unknown' }),
      'hang',
    );
    const first = c.send(reply, 'hola')!;
    await flush();
    c.retry(first); // T-B7 retry of an ID the server may never have seen
    await flush();
    const again = c.sendAgain(first)!; // a fresh ID
    await flush();
    expect([body(0), body(1), body(2)].map((b) => [b.clientId, b.gatewayId])).toEqual([
      [first, 'gw-prd'],
      [first, 'gw-prd'],
      [again, 'gw-prd'],
    ]);
    c.stop();
  });
});
