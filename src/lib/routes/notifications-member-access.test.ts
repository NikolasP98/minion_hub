import { describe, expect, it } from 'vitest';
import { decideRouteAccess } from './route-access-policies';

describe('Notifications personal feed route', () => {
  it.each([
    // An organization owner without a platform role is the same input as a member.
    ['member or organization owner', 'user'],
    ['platform admin', 'admin'],
  ] as const)('admits a signed-in %s independently of admin review grants', (_name, role) => {
    expect(
      decideRouteAccess('/notifications', {
        authenticated: true,
        role,
        permissions: new Set(),
      }).allowed,
    ).toBe(true);
  });

  it('requires a session for direct navigation and data navigation', () => {
    for (const path of ['/notifications', '/notifications?unread=1', '/notifications/']) {
      expect(decideRouteAccess(path, { authenticated: false }).allowed).toBe(false);
    }
  });

  it('does not grant notification configuration or access-review authority', () => {
    for (const path of ['/settings/notifications', '/users/join-requests']) {
      expect(
        decideRouteAccess(path, {
          authenticated: true,
          role: 'user',
          permissions: new Set(),
        }).allowed,
      ).toBe(false);
    }
  });
});
