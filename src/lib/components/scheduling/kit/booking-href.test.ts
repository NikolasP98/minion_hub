import { beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';

// The real route policy (`canViewPath`) over a mocked session: which calendar a
// viewer is sent to follows the same registry the server guard enforces.
const pageData: {
  user: { role: 'user' };
  permissions: { permissions: string[] };
  activeOrgKind: 'business';
} = { user: { role: 'user' }, permissions: { permissions: [] }, activeOrgKind: 'business' };

vi.mock('$app/state', () => ({ page: { data: pageData } }));

// can.svelte pulls the nav model (route manifest + icon map): a cold transform takes ~30s.
beforeAll(async () => {
  await import('./booking-href');
}, 180_000);

beforeEach(() => {
  pageData.permissions.permissions = [];
});

describe('bookingHref', () => {
  test('a scheduling viewer goes to the scheduling calendar, id encoded', async () => {
    const { bookingHref } = await import('./booking-href');
    pageData.permissions.permissions = ['scheduling:view', 'pos:view', 'pos.appointments:view'];
    expect(bookingHref('bk 1/2')).toBe('/scheduling/calendar?booking=bk%201%2F2');
  });

  test('a POS-only viewer (cashier without scheduling:view) goes to the POS calendar', async () => {
    const { bookingHref } = await import('./booking-href');
    // Sub-page keys arrive expanded in the session list (`pos.appointments` inherits `pos`).
    pageData.permissions.permissions = ['pos:view', 'pos.appointments:view'];
    expect(bookingHref('b1')).toBe('/pos/appointments?booking=b1');
  });

  test('a viewer who can open neither calendar gets no link', async () => {
    const { bookingHref } = await import('./booking-href');
    pageData.permissions.permissions = ['crm:view', 'finance:view'];
    expect(bookingHref('b1')).toBeUndefined();
  });

  test('retired services deep-link into the surviving visit and never the retired drawer', async () => {
    const { retiredServiceHref } = await import('./booking-href');
    pageData.permissions.permissions = ['scheduling:view'];
    expect(retiredServiceHref('surviving', 'retired id')).toBe(
      '/scheduling/calendar?booking=surviving&retiredService=retired%20id',
    );
  });
});
