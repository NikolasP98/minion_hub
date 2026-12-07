import { once } from 'node:events';
import { WebSocketServer } from 'ws';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ testPhones: null as string[] | null, target: vi.fn() }));
vi.mock('$server/services/gateway-lease.service', () => ({ resolveOrgChannelTarget: h.target }));
vi.mock('./reminder-config.service', () => ({
  getReminderConfig: async () => ({ testPhones: h.testPhones }),
}));

import {
  normalizeTestPhones,
  ReminderSenderUnavailableError,
  ReminderWithheldError,
  sendReminderMessage,
  testListAllows,
} from './reminder-egress';
import { runWithBuildChannel } from '$server/gateway-channel';

const ctx = { db: {} as never, tenantId: 'org-1' };
const accountId = `+${'0'.repeat(8)}738`;
const msg = (to: string) => ({
  channel: 'whatsapp',
  to,
  text: 'hola',
  idempotencyKey: 'k',
  accountId,
});
let server: WebSocketServer;
let url: string;
let orgIds: string[] | undefined;
let linked: boolean;
const calls: Array<{ method: string; params: Record<string, unknown> }> = [];

beforeAll(async () => {
  server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a local TCP address');
  url = `ws://127.0.0.1:${address.port}`;
  server.on('connection', (socket) => {
    socket.send(JSON.stringify({ type: 'event', event: 'connect.challenge' }));
    socket.on('message', (raw) => {
      const { id, method, params } = JSON.parse(String(raw));
      calls.push({ method, params });
      const reply = (result: unknown) =>
        socket.send(JSON.stringify({ type: 'res', id, ok: true, result }));
      if (method === 'connect') reply({});
      if (method === 'channels.status') {
        reply({
          channelAccounts: { whatsapp: [{ accountId, orgIds, linked }, { accountId: 'default' }] },
          channelDefaultAccountId: { whatsapp: 'default' },
        });
      }
      if (method === 'channels.send') reply({ messageId: 'm1' });
    });
  });
});

afterAll(async () => {
  for (const client of server.clients) client.terminate();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  h.testPhones = null;
  h.target.mockReset().mockResolvedValue({ gatewayId: 'faces-prd', url, token: 'fixture-token' });
  orgIds = ['org-1'];
  linked = true;
  calls.length = 0;
});

describe('spec 139 §7: the reminders test list', () => {
  it('normalizes to digits, dedupes, and turns an empty list into null', () => {
    expect(
      normalizeTestPhones(['+51 900 000 738', '51900000738', ' ', '+1 (415) 555-0100']),
    ).toEqual(['51900000738', '14155550100']);
    expect(normalizeTestPhones([])).toBeNull();
    expect(normalizeTestPhones(['', '  '])).toBeNull();
    expect(() => normalizeTestPhones(['12345'])).toThrow(RangeError);
    expect(() => normalizeTestPhones(['1234567890123456'])).toThrow(RangeError);
    expect(() =>
      normalizeTestPhones(Array.from({ length: 21 }, (_, i) => `519000000${10 + i}`)),
    ).toThrow(RangeError);
  });

  it('no list lets everyone through; a list lets only listed phones, by their last 9 digits', () => {
    expect(testListAllows(null, '+51999000001')).toBe(true);
    expect(testListAllows([], 'ana@example.com')).toBe(true);
    const list = ['51900000738'];
    expect(testListAllows(list, '+51 900 000 738')).toBe(true);
    expect(testListAllows(list, '900000738')).toBe(true);
    expect(testListAllows(list, '+51999000001')).toBe(false);
    expect(testListAllows(list, 'ana@example.com')).toBe(false);
    expect(testListAllows(list, null)).toBe(false);
  });

  it('the gate refuses an unlisted recipient even when the caller did not check', async () => {
    h.testPhones = ['51900000738'];
    await expect(sendReminderMessage(ctx, msg('+51999000001'))).rejects.toBeInstanceOf(
      ReminderWithheldError,
    );
    expect(h.target).not.toHaveBeenCalled();
    await expect(sendReminderMessage(ctx, msg('+51900000738'))).resolves.toBe('m1');
    expect(calls.find((call) => call.method === 'channels.send')?.params).toMatchObject({
      to: '+51900000738',
    });
  });

  it('checks and sends on one org production target, with no profile or request', async () => {
    const message = msg('+51999000001');
    await expect(sendReminderMessage(ctx, message)).resolves.toBe('m1');
    expect(h.target.mock.calls).toEqual([['org-1', 'prd']]);
    expect(calls.map((call) => call.method)).toEqual([
      'connect',
      'channels.status',
      'connect',
      'channels.send',
    ]);
    expect(calls[0]?.params.auth).toEqual({ token: 'fixture-token' });
    expect(calls[2]?.params.auth).toEqual({ token: 'fixture-token' });
    expect(calls[3]?.params).toEqual(message);
  });

  it('cannot be rerouted to dev by the browser’s build channel', async () => {
    await runWithBuildChannel('dev', () => sendReminderMessage(ctx, msg('+51999000001')));
    expect(h.target.mock.calls).toEqual([['org-1', 'prd']]);
  });

  it('fails without sending when the org has no production lease candidate', async () => {
    h.target.mockResolvedValue(null);
    await expect(sendReminderMessage(ctx, msg('+51999000001'))).rejects.toThrow(
      'No production gateway could be resolved',
    );
    expect(calls).toEqual([]);
  });

  it.each([
    { state: 'missing', tags: undefined },
    { state: 'empty', tags: [] },
    { state: 'another org', tags: ['another-org'] },
  ])('does not send when sender tags are $state', async ({ tags }) => {
    orgIds = tags;
    await expect(sendReminderMessage(ctx, msg('+51999000001'))).rejects.toThrow(
      /sender ending 738.*channels\.accountOrgs\.whatsapp\[<exact account ID>\]/,
    );
    expect(calls.map((call) => call.method)).toEqual(['connect', 'channels.status']);
  });

  it('refuses without resolving a target when no explicit sender is selected', async () => {
    await expect(
      sendReminderMessage(ctx, { ...msg('+51999000001'), accountId: undefined }),
    ).rejects.toBeInstanceOf(ReminderSenderUnavailableError);
    expect(h.target).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it('does not send from a tagged but unlinked sender', async () => {
    linked = false;
    await expect(sendReminderMessage(ctx, msg('+51999000001'))).rejects.toThrow('not linked');
    expect(calls.map((call) => call.method)).toEqual(['connect', 'channels.status']);
  });
});
