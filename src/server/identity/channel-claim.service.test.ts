import { describe, it, expect, vi } from 'vitest';
import { normalizeChannelUserId, verifyOtpClaim } from './channel-claim.service';

const db = vi.hoisted(() => ({
  profile: vi.fn(),
  claim: vi.fn(),
  update: vi.fn(),
}));
vi.mock('$server/supabase', () => ({
  supabaseAdmin: () => ({
    from(table: string) {
      const query = {
        select: () => query,
        eq: () => query,
        maybeSingle: table === 'profiles' ? db.profile : db.claim,
        update: (patch: unknown) => {
          db.update(patch);
          return query;
        },
      };
      return query;
    },
  }),
}));

describe('normalizeChannelUserId', () => {
  it('strips non-digits from whatsapp numbers (E.164 digits, no +)', () => {
    expect(normalizeChannelUserId('whatsapp', '+51 922 286 663')).toBe('51922286663');
    expect(normalizeChannelUserId('whatsapp', '(555) 010-2030')).toBe('5550102030');
  });

  it('strips a leading @ from telegram handles', () => {
    expect(normalizeChannelUserId('telegram', '@nikolas')).toBe('nikolas');
    expect(normalizeChannelUserId('telegram', ' 123456789 ')).toBe('123456789');
  });

  it('passes through unknown channels trimmed', () => {
    expect(normalizeChannelUserId('discord', '  abc#123  ')).toBe('abc#123');
  });
});

it('an existing WhatsApp OTP cannot be confirmed while Off and keeps its attempts intact', async () => {
  const userId = '11111111-1111-4111-8111-111111111111';
  db.profile.mockResolvedValue({ data: { id: userId } });
  db.claim.mockResolvedValue({
    data: {
      id: 'claim-1',
      channel: 'whatsapp',
      method: 'otp',
      code_hash: '0'.repeat(64),
      expires_at: new Date(Date.now() + 60_000).toISOString(),
      attempts: 0,
      max_attempts: 5,
    },
  });
  const input = { supabaseId: userId, requestId: 'claim-1', code: '100000' };
  expect(await verifyOtpClaim({ ...input, hiddenChannels: ['whatsapp'] })).toEqual({
    ok: false,
    reason: 'channel_disabled',
  });
  expect(db.update).not.toHaveBeenCalled();
  expect(await verifyOtpClaim(input)).toEqual({ ok: false, reason: 'mismatch' });
  expect(db.update).toHaveBeenCalledExactlyOnceWith({ attempts: 1 });
});
