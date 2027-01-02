import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Module } from '$server/services/rbac.service';

const boundary = vi.hoisted(() => ({ can: vi.fn(), listUsers: vi.fn(), writes: vi.fn() }));
vi.mock('$server/auth/core-ctx', () => ({
  getCoreCtx: async () => ({ db: {}, tenantId: 'fixture-org', profileId: 'fixture-user' }),
}));
vi.mock('$server/db/pg-client', async (original) => ({
  ...(await original<typeof import('$server/db/pg-client')>()),
  getCoreDb: () => ({}),
}));
// Synthetic role grants; the real check is covered by the rbac.service tests.
vi.mock('$server/services/rbac.service', async (original) => {
  const actual = await original<typeof import('$server/services/rbac.service')>();
  return {
    ...actual,
    requireOrgCapability: async (_locals: unknown, module: Module, action: string) => {
      if (!boundary.can(module, action)) throw Object.assign(new Error('denied'), { status: 403 });
    },
  };
});
vi.mock('$server/services/user.service', () => ({ listUsers: boundary.listUsers }));
vi.mock('$server/services/activity.service', () => ({ recordAudit: vi.fn() }));
vi.mock('$server/db/with-org-core', () => ({
  withOrgCore: async (_ctx: unknown, fn: (tx: unknown) => unknown) =>
    fn({
      select: () => ({ from: () => ({ where: async () => [{ owner: 'fixture-user' }] }) }),
      update: () => ({
        set: (values: unknown) => ({ where: async () => boundary.writes(values) }),
      }),
    }),
}));

import { PATCH } from './+server';

const areas = [
  ['support_issue', 'support'],
  ['crm_contact', 'crm'],
  ['sales_order', 'sales'],
] as const;

const send = (docType: string) =>
  PATCH({
    locals: { user: { role: 'member', supabaseId: 'fixture-user' } },
    request: new Request('http://localhost/api/work/reassign', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ docType, docId: 'fixture-doc', newOwner: 'colleague' }),
    }),
  } as unknown as Parameters<typeof PATCH>[0]);

describe('My Work reassign', () => {
  beforeEach(() => {
    boundary.writes.mockReset();
    boundary.listUsers.mockResolvedValue([{ id: 'colleague' }]);
  });

  it.each(areas)('refuses %s without edit on %s', async (docType, area) => {
    // Everything except edit on this one area.
    boundary.can.mockImplementation((m: string, a: string) => !(m === area && a === 'edit'));
    await expect(send(docType)).rejects.toMatchObject({ status: 403 });
    expect(boundary.writes).not.toHaveBeenCalled();
  });

  it.each(areas)('hands over %s with edit on %s alone', async (docType, area) => {
    boundary.can.mockImplementation((m: string, a: string) => m === area && a === 'edit');
    expect((await send(docType)).status).toBe(200);
    expect(boundary.writes).toHaveBeenCalledWith({ ownerId: 'colleague' });
  });

  it('answers 404 for a record type outside the queue', async () => {
    boundary.can.mockReturnValue(true);
    await expect(send('invoice')).rejects.toMatchObject({ status: 404 });
  });
});
