import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  let broadcastHandler: ((payload: unknown) => void) | null = null;
  let subscribeHandler: ((status: string, error?: Error) => void) | null = null;
  const channel = {
    on: vi.fn((_type: string, _filter: unknown, handler: (payload: unknown) => void) => {
      broadcastHandler = handler;
      return channel;
    }),
    subscribe: vi.fn((handler: (status: string, error?: Error) => void) => {
      subscribeHandler = handler;
      return channel;
    }),
  };
  const client = {
    channel: vi.fn(() => channel),
    removeChannel: vi.fn(async () => 'ok'),
    realtime: { setAuth: vi.fn(async () => {}) },
  };
  return {
    channel,
    client,
    getBroadcastHandler: () => broadcastHandler,
    getSubscribeHandler: () => subscribeHandler,
    resetHandlers: () => {
      broadcastHandler = null;
      subscribeHandler = null;
    },
  };
});

vi.mock('$lib/supabase/client', () => ({
  supabaseBrowser: () => mocks.client,
}));

import {
  disconnectOrgRealtime,
  messageRealtimeTopic,
  subscribeMessageCommitted,
  subscribeModulesChanged,
  subscribePluginsChanged,
} from './org-events';

describe('org realtime channel', () => {
  beforeEach(() => {
    disconnectOrgRealtime();
    mocks.resetHandlers();
    vi.clearAllMocks();
  });

  afterEach(() => {
    disconnectOrgRealtime();
    vi.useRealTimers();
  });

  it('shares one private channel and one auth join per org', async () => {
    const first = vi.fn();
    const second = vi.fn();
    const unsubscribeFirst = subscribeMessageCommitted('org-1', 'profile-1', first);
    const unsubscribeSecond = subscribeMessageCommitted('org-1', 'profile-1', second);

    await Promise.resolve();

    expect(mocks.client.channel).toHaveBeenCalledTimes(1);
    expect(mocks.client.channel).toHaveBeenCalledWith(messageRealtimeTopic('org-1', 'profile-1'), {
      config: { private: true },
    });
    expect(mocks.client.realtime.setAuth).toHaveBeenCalledTimes(1);
    expect(mocks.channel.subscribe).toHaveBeenCalledTimes(1);

    unsubscribeFirst();
    expect(mocks.client.removeChannel).not.toHaveBeenCalled();
    unsubscribeSecond();
    expect(mocks.client.removeChannel).toHaveBeenCalledTimes(1);
  });

  it('dispatches only valid message.committed payloads', async () => {
    const handler = vi.fn();
    subscribeMessageCommitted('org-1', 'profile-1', handler);
    await Promise.resolve();

    mocks.getBroadcastHandler()?.({ event: 'message.committed', payload: {} });
    mocks.getBroadcastHandler()?.({
      event: 'message.committed',
      payload: { version: 1, id: 'incomplete' },
    });
    mocks.getBroadcastHandler()?.({
      event: 'some.future.event',
      payload: {},
    });

    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith();
  });

  it('dispatches modules.changed version 1 only, on the same join as messages', async () => {
    const messages = vi.fn();
    const modules = vi.fn();
    subscribeMessageCommitted('org-1', 'profile-1', messages);
    subscribeModulesChanged('org-1', 'profile-1', modules);
    await Promise.resolve();
    expect(mocks.client.channel).toHaveBeenCalledTimes(1);

    const send = (payload: unknown) =>
      mocks.getBroadcastHandler()?.({ event: 'modules.changed', payload });
    send({ version: 2 });
    send({});
    send(null);
    send('1');
    expect(modules).not.toHaveBeenCalled();
    send({ version: 1 });
    expect(modules).toHaveBeenCalledTimes(1);
    expect(messages).not.toHaveBeenCalled();
  });

  it('reports private-channel status without creating another channel', async () => {
    const status = vi.fn();
    subscribeMessageCommitted('org-1', 'profile-1', vi.fn(), status);
    await Promise.resolve();

    expect(status).toHaveBeenCalledWith('CONNECTING');
    mocks.getSubscribeHandler()?.('SUBSCRIBED');
    expect(status).toHaveBeenLastCalledWith('SUBSCRIBED', undefined);
  });

  it('handles only the versioned plugin hint and signals a re-subscribe', async () => {
    const changed = vi.fn();
    const rejoined = vi.fn();
    subscribePluginsChanged('org-1', 'profile-1', changed, rejoined);
    await Promise.resolve();
    const send = (payload: unknown) =>
      mocks.getBroadcastHandler()?.({ event: 'plugins.changed', payload });
    send({ version: 2 });
    send({ version: 1, org: 'another-org' });
    send(null);
    expect(changed).not.toHaveBeenCalled();
    send({ version: 1 });
    expect(changed).toHaveBeenCalledOnce();
    mocks.getSubscribeHandler()?.('SUBSCRIBED');
    expect(rejoined).not.toHaveBeenCalled();
    mocks.getSubscribeHandler()?.('CHANNEL_ERROR');
    mocks.getSubscribeHandler()?.('SUBSCRIBED');
    expect(rejoined).toHaveBeenCalledOnce();
    expect(mocks.client.channel).toHaveBeenCalledOnce();
  });

  it('accepts the committed plugin hint with the Realtime delivery ID but no extra application fields', async () => {
    const changed = vi.fn();
    subscribePluginsChanged('org-1', 'profile-1', changed, vi.fn());
    await Promise.resolve();
    const deliver = mocks.getBroadcastHandler()!;
    deliver({
      event: 'plugins.changed',
      meta: { id: 'db-broadcast' },
      payload: { version: 1, id: 'unrelated' },
    });
    deliver({
      event: 'plugins.changed',
      meta: { id: 'db-broadcast' },
      payload: { version: 1, id: 'db-broadcast', org: 'org-2' },
    });
    expect(changed).not.toHaveBeenCalled();
    deliver({
      event: 'plugins.changed',
      meta: { id: 'db-broadcast' },
      payload: { version: 1, id: 'db-broadcast' },
    });
    expect(changed).toHaveBeenCalledOnce();
  });

  it('recovers from an auth failure and a terminal close on the same private topic', async () => {
    vi.useFakeTimers();
    mocks.client.realtime.setAuth.mockRejectedValueOnce(new Error('session unavailable'));
    const status = vi.fn();
    subscribeMessageCommitted('org-1', 'profile-1', vi.fn(), status);
    await vi.advanceTimersByTimeAsync(0);
    expect(status).toHaveBeenLastCalledWith('CHANNEL_ERROR', expect.any(Error));
    expect(mocks.client.channel).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(5_000);
    mocks.getSubscribeHandler()?.('SUBSCRIBED');
    expect(status).toHaveBeenLastCalledWith('SUBSCRIBED', undefined);

    mocks.getSubscribeHandler()?.('CLOSED');
    expect(status).toHaveBeenLastCalledWith('CLOSED', undefined);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(mocks.client.channel.mock.calls).toEqual([
      ['org:org-1:crm-messages:v1:profile-1', { config: { private: true } }],
      ['org:org-1:crm-messages:v1:profile-1', { config: { private: true } }],
    ]);
    mocks.getSubscribeHandler()?.('SUBSCRIBED');
    expect(status).toHaveBeenLastCalledWith('SUBSCRIBED', undefined);
  });
});
