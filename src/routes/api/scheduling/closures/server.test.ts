import type { RequestHandler } from '@sveltejs/kit';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getCoreCtx: vi.fn(),
  isModuleEnabled: vi.fn(),
  create: vi.fn(),
  reopen: vi.fn(),
}));
vi.mock('$server/auth/authorize', () => ({ requireAuth: vi.fn() }));
vi.mock('$server/auth/core-ctx', () => ({ getCoreCtx: mocks.getCoreCtx }));
vi.mock('$server/services/modules.service', () => ({ isModuleEnabled: mocks.isModuleEnabled }));
vi.mock('./_handlers', () => ({
  createClosuresResponse: mocks.create,
  reopenClosureResponse: mocks.reopen,
}));

import { POST as createClosure } from './+server';
import { POST as reopenClosure } from './[id]/reopen/+server';

const event = {
  locals: {},
  params: { id: 'closure-1' },
  request: new Request('http://127.0.0.1/fixture', { method: 'POST' }),
} as Parameters<RequestHandler>[0];

describe.each([
  ['create closure', createClosure],
  ['reopen closure', reopenClosure],
] as const)('%s', (_label, post) => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getCoreCtx.mockResolvedValue({ tenantId: 'fixture-org' });
    mocks.isModuleEnabled.mockResolvedValue(false);
  });

  it('rejects disabled Scheduling with an exact 404 envelope before writing', async () => {
    try {
      await post(event);
      expect.unreachable();
    } catch (failure) {
      expect(failure).toHaveProperty('status', 404);
      expect(failure).toHaveProperty('body', {
        message: 'Not found',
        error: 'Not found',
        code: 'module_disabled',
      });
    }
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.reopen).not.toHaveBeenCalled();
  });

  it('keeps the 401 ahead of the module guard when there is no organization', async () => {
    mocks.getCoreCtx.mockResolvedValue(null);
    await expect(post(event)).rejects.toMatchObject({ status: 401 });
    expect(mocks.isModuleEnabled).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.reopen).not.toHaveBeenCalled();
  });
});
