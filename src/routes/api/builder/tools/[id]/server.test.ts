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

  it('lets an organization tool manager save a draft of a published tool', async () => {
    mocks.getBuiltTool.mockResolvedValue({ status: 'published', revision: 'reviewed' });
    mocks.updateBuiltTool.mockResolvedValue({ revision: 'next', hasDraft: true });
    const response = await PUT(event('user', { scriptCode: '// draft', revision: 'reviewed' }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, revision: 'next', hasDraft: true });
    expect(mocks.updateBuiltTool).toHaveBeenCalledExactlyOnceWith(
      mocks.ctx,
      'tool-1',
      { scriptCode: '// draft' },
      'reviewed',
    );
    expect(mocks.publishBuiltTool).not.toHaveBeenCalled();
  });

  it('lets a platform admin publish the reviewed revision', async () => {
    mocks.publishBuiltTool.mockResolvedValue({ revision: 'published', hasDraft: false });
    const request = event('admin', {
      action: 'publish',
      revision: 'reviewed',
      scriptCode: '// ignored',
    });
    const response = await PUT(request);
    expect(await response.json()).toEqual({ ok: true, revision: 'published', hasDraft: false });
    expect(mocks.requireOrgCapability).toHaveBeenCalledWith(request.locals, 'tools', 'manage');
    expect(mocks.publishBuiltTool).toHaveBeenCalledExactlyOnceWith(mocks.ctx, 'tool-1', 'reviewed');
    expect(mocks.updateBuiltTool).not.toHaveBeenCalled();
  });

  it('requires a revision for draft saves and publication', async () => {
    await expect(PUT(event('user', { name: 'Updated tool' }))).rejects.toMatchObject({
      status: 400,
    });
    await expect(PUT(event('admin', { action: 'publish' }))).rejects.toMatchObject({ status: 400 });
    expect(mocks.updateBuiltTool).not.toHaveBeenCalled();
    expect(mocks.publishBuiltTool).not.toHaveBeenCalled();
  });

  it('denies staff without the tools manage right before writing', async () => {
    mocks.requireOrgCapability.mockRejectedValue({ status: 403 });
    await expect(
      PUT(event('user', { revision: 'reviewed', name: 'Updated tool' })),
    ).rejects.toMatchObject({ status: 403 });
    expect(mocks.updateBuiltTool).not.toHaveBeenCalled();
  });

  it('preserves the update response for an unknown tool', async () => {
    const response = await PUT(event('user', { revision: 'reviewed', name: 'Updated tool' }));
    expect(await response.json()).toEqual({ ok: true });
  });

  it('returns not found when the tool cannot be published in this tenant', async () => {
    await expect(
      PUT(event('admin', { action: 'publish', revision: 'reviewed' })),
    ).rejects.toMatchObject({ status: 404 });
  });
});
