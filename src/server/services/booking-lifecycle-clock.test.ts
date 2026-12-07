import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  env: {} as Record<string, string | undefined>,
  db: vi.fn(),
  resources: vi.fn(),
  mark: vi.fn(),
}));
vi.mock('$env/dynamic/private', () => ({ env: h.env }));
vi.mock('$server/db/pg-client', () => ({ getCoreDb: h.db }));
vi.mock('./scheduling.service', () => ({ listResources: h.resources }));
vi.mock('./scheduling-bookings.service', () => ({ markPastBookingsToClose: h.mark }));

import { runBookingLifecycleClock } from './booking-lifecycle-clock.service';
import { bookingLifecycleEnabled } from './booking-lifecycle-config';

const now = new Date('2026-11-15T05:15:00Z');

beforeEach(() => {
  vi.clearAllMocks();
  delete h.env.HUB_BOOKING_LIFECYCLE_134_ORG_IDS;
});

describe('booking lifecycle activation', () => {
  it('does not open a DB handle with absent, empty, or wildcard-only configuration', async () => {
    for (const setting of [undefined, '', ' , * , ']) {
      h.env.HUB_BOOKING_LIFECYCLE_134_ORG_IDS = setting;
      expect(bookingLifecycleEnabled('org-a')).toBe(false);
      await expect(runBookingLifecycleClock(now)).resolves.toEqual([]);
    }
    expect(h.db).not.toHaveBeenCalled();
    expect(h.mark).not.toHaveBeenCalled();
  });

  it('visits only allowlisted organizations, using the same zone policy as their calendars', async () => {
    h.env.HUB_BOOKING_LIFECYCLE_134_ORG_IDS = 'org-a, org-b, org-a';
    h.db.mockReturnValue('fixture');
    h.resources
      .mockResolvedValueOnce([{ active: false, timezone: 'Europe/Madrid' }])
      .mockResolvedValueOnce([{ active: true, timezone: 'Europe/Madrid' }]);
    h.mark.mockResolvedValue(2);
    expect(bookingLifecycleEnabled('org-ab')).toBe(false);
    expect(bookingLifecycleEnabled('org-b')).toBe(true);
    await expect(runBookingLifecycleClock(now)).resolves.toEqual([
      { orgId: 'org-a', changed: 2 },
      { orgId: 'org-b', changed: 2 },
    ]);
    expect(h.mark.mock.calls).toEqual([
      [{ db: 'fixture', tenantId: 'org-a' }, new Date('2026-11-15T05:00:00Z')],
      [{ db: 'fixture', tenantId: 'org-b' }, new Date('2026-11-14T23:00:00Z')],
    ]);
  });
});
