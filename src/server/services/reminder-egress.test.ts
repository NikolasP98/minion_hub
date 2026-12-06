import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ testPhones: null as string[] | null, send: vi.fn() }));
vi.mock('$lib/server/gateway-rpc', () => ({ gatewayCall: h.send }));
vi.mock('./reminder-config.service', () => ({
  getReminderConfig: async () => ({ testPhones: h.testPhones }),
}));

import {
  normalizeTestPhones,
  ReminderWithheldError,
  sendReminderMessage,
  testListAllows,
} from './reminder-egress';

const ctx = { db: {} as never, tenantId: 'org-1' };
const msg = (to: string) => ({ channel: 'whatsapp', to, text: 'hola', idempotencyKey: 'k' });

beforeEach(() => {
  h.testPhones = null;
  h.send.mockReset();
  h.send.mockResolvedValue({ messageId: 'm1' });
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
    expect(h.send).not.toHaveBeenCalled();
    await expect(sendReminderMessage(ctx, msg('+51900000738'))).resolves.toBe('m1');
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(h.send.mock.calls[0]![1]).toMatchObject({ to: '+51900000738' });
  });

  it('with no list the gate sends to anyone', async () => {
    await expect(sendReminderMessage(ctx, msg('+51999000001'))).resolves.toBe('m1');
  });
});
