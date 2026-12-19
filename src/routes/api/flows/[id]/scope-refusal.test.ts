import { expect, it, vi } from 'vitest';
import { PUT } from './+server';
import { POST } from './runs/+server';

const access = vi.hoisted(() => ({ db: { select: vi.fn() } }));
vi.mock('$server/auth/authorize', () => ({ requireAuth: () => ({ id: 'fixture' }) }));
vi.mock('$server/auth/flows-ctx', () => ({
  getFlowsCtx: async () => ({ tenantId: 'org-b', db: access.db }),
}));
vi.mock('$server/db/with-org-core', () => ({ withOrgCore: vi.fn() }));

it.each([PUT, POST])(
  'refuses a captured org mismatch before reading or mutating a flow',
  async (handler) => {
    const fixture = {
      params: { id: 'flow-a' },
      locals: {},
      request: new Request('https://example.invalid/api/flows/flow-a', {
        headers: { 'x-hub-flow-org': 'org-a' },
      }),
    };
    await expect(handler(fixture as Parameters<typeof handler>[0])).rejects.toMatchObject({
      status: 409,
    });
    expect(access.db.select).not.toHaveBeenCalled();
  },
);

it('refuses an Apply request captured under a different authenticated actor', async () => {
  const fixture = {
    params: { id: 'flow-a' },
    locals: {},
    request: new Request('https://example.invalid/api/flows/flow-a', {
      method: 'PUT',
      headers: { 'x-hub-flow-org': 'org-b', 'x-hub-flow-actor': 'another-editor' },
      body: JSON.stringify({ expectedUpdatedAt: 1, nodes: [], edges: [] }),
    }),
  };
  await expect(PUT(fixture as Parameters<typeof PUT>[0])).rejects.toMatchObject({ status: 409 });
  expect(access.db.select).not.toHaveBeenCalled();
});
