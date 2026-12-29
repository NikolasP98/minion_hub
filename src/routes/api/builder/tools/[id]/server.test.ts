import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  ctx: { tenantId: 'org-1' },
  getBuiltTool: vi.fn(),
  updateBuiltTool: vi.fn(),
  publishBuiltTool: vi.fn(),
  requireOrgCapability: vi.fn(),
}));

vi.mock('$server/auth/core-ctx', () => ({
  requireCoreCtx: async () => mocks.ctx,
}));
vi.mock('$server/services/rbac.service', () => ({
  requireOrgCapability: mocks.requireOrgCapability,
}));
vi.mock('$server/services/builder.service', () => ({
  getBuiltTool: mocks.getBuiltTool,
  updateBuiltTool: mocks.updateBuiltTool,
  publishBuiltTool: mocks.publishBuiltTool,
}));

import { PUT } from './+server';

function event(role: 'user' | 'admin', body: Record<string, unknown>) {
  return {
    locals: { user: { id: 'user-1', role } },
    params: { id: 'tool-1' },
    request: new Request('https://hub.example.test/api/builder/tools/tool-1', {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  } as Parameters<typeof PUT>[0];
}

describe('PUT /api/builder/tools/:id', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.requireOrgCapability.mockResolvedValue(null);
  });

  it('requires a platform admin to publish a tool', async () => {
    const request = event('user', { action: 'publish' });
    await expect(PUT(request)).rejects.toMatchObject({ status: 403 });
    expect(mocks.requireOrgCapability).toHaveBeenCalledWith(request.locals, 'tools', 'manage');
    expect(mocks.publishBuiltTool).not.toHaveBeenCalled();
  });

  it('lets a platform admin publish a tool', async () => {
    const request = event('admin', { action: 'publish' });
    const response = await PUT(request);
    expect(response.status).toBe(200);
    expect(mocks.requireOrgCapability).toHaveBeenCalledWith(request.locals, 'tools', 'manage');
    expect(mocks.publishBuiltTool).toHaveBeenCalledExactlyOnceWith(mocks.ctx, 'tool-1');
  });

  it('requires a platform admin to edit a published tool', async () => {
    mocks.getBuiltTool.mockResolvedValue({ status: 'published' });
    await expect(PUT(event('user', { name: 'Updated tool' }))).rejects.toMatchObject({
      status: 403,
    });
    expect(mocks.updateBuiltTool).not.toHaveBeenCalled();
  });

  it.each([
    { role: 'user', status: 'draft' },
    { role: 'admin', status: 'published' },
  ] as const)('lets a $role with tools:manage edit a $status tool', async ({ role, status }) => {
    mocks.getBuiltTool.mockResolvedValue({ status });
    const response = await PUT(event(role, { name: 'Updated tool' }));
    expect(response.status).toBe(200);
    expect(mocks.updateBuiltTool).toHaveBeenCalledOnce();
    const options = mocks.updateBuiltTool.mock.calls[0][2] as {
      authorizePublishedEdit: () => void;
    };
    if (role === 'admin') expect(options.authorizePublishedEdit).not.toThrow();
    else expect(options.authorizePublishedEdit).toThrow(expect.objectContaining({ status: 403 }));
    expect(mocks.publishBuiltTool).not.toHaveBeenCalled();
  });

  it('preserves the update response for an unknown tool', async () => {
    mocks.getBuiltTool.mockResolvedValue(null);
    const response = await PUT(event('user', { name: 'Updated tool' }));
    expect(response.status).toBe(200);
  });
});
