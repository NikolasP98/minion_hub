import { describe, expect, it, vi } from 'vitest';

vi.mock('$lib/server/gateway-rpc', () => ({ resolveOrgGatewayRpc: vi.fn() }));

import { dayRelation } from './reminders.service';

// Spec 139 §6: "hoy" / "mañana" are calendar days in the resource's timezone, not 24-hour spans.
describe('dayRelation', () => {
  const LIMA = 'America/Lima'; // UTC-5, no DST

  it('an appointment at 16:00 today, sent at 09:00, is today', () => {
    expect(dayRelation('2026-12-05T21:00:00Z', LIMA, new Date('2026-12-05T14:00:00Z'))).toBe(
      'today',
    );
  });

  it('an appointment at 09:00 tomorrow, sent at 20:00 today, is tomorrow (fewer than 24 h away)', () => {
    expect(dayRelation('2026-12-06T14:00:00Z', LIMA, new Date('2026-12-06T01:00:00Z'))).toBe(
      'tomorrow',
    );
  });

  it('the UTC date is not used: 23:00 in Lima is already the next UTC day', () => {
    // Sent Fri 5 Dec 22:00 Lima (= Sat 03:00 UTC); appointment Sat 6 Dec 10:00 Lima.
    expect(dayRelation('2026-12-06T15:00:00Z', LIMA, new Date('2026-12-06T03:00:00Z'))).toBe(
      'tomorrow',
    );
  });

  it('two days out is later; an unknown timezone gives no day word', () => {
    expect(dayRelation('2026-12-07T21:00:00Z', LIMA, new Date('2026-12-05T14:00:00Z'))).toBe(
      'later',
    );
    expect(dayRelation('2026-12-07T21:00:00Z', 'Not/AZone', new Date())).toBeUndefined();
  });
});
