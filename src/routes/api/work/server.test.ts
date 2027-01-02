import { describe, expect, it, vi } from 'vitest';
import { createMockDb } from '$server/test-utils/mock-db';
import type { Module } from '$server/services/rbac.service';

const boundary = vi.hoisted(() => ({
  ctx: vi.fn(),
  can: vi.fn(),
}));
vi.mock('$server/auth/core-ctx', () => ({ getCoreCtx: boundary.ctx }));
vi.mock('$server/services/rbac.service', async (original) => ({
  ...(await original<typeof import('$server/services/rbac.service')>()),
  resolveCapabilities: async () => ({ can: boundary.can }),
}));

import { GET } from './+server';

describe('My Work queue', () => {
  it.each([{ sources: ['crm'] as Module[] }, { sources: [] as Module[] }])(
    'reads only the allowed source set $sources',
    async ({ sources }) => {
      const { db, resolveSequence } = createMockDb();
      boundary.ctx.mockResolvedValue({ db, tenantId: 'fixture-org', profileId: 'fixture-user' });
      boundary.can.mockImplementation(
        (module: Module, verb: string) =>
          verb === 'view' && (module === 'projects' || sources.includes(module)),
      );
      const item = { id: 'lead', title: 'Fixture lead', createdAt: new Date('2026-12-01T00:00Z') };
      resolveSequence([[item], [item], [item]]);

      const response = await GET({
        locals: { user: { role: 'member', supabaseId: 'fixture-user' } },
      } as unknown as Parameters<typeof GET>[0]);

      expect(await response.json()).toMatchObject(
        sources.length ? [{ docType: 'crm_contact', id: item.id }] : [],
      );
      expect(db.select).toHaveBeenCalledTimes(sources.length);
    },
  );
});
