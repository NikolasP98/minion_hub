import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  can: vi.fn(),
  listBuiltTools: vi.fn(),
  listBuiltToolEditorViews: vi.fn(),
}));

vi.mock('$server/auth/assistant-principal', () => ({
  resolveAssistantPrincipal: async () => ({
    orgId: 'org-1',
    principalId: 'profile-1',
    capabilities: { can: mocks.can },
  }),
}));
vi.mock('$server/db/pg-client', () => ({ getCoreDb: () => ({}) }));
vi.mock('$server/services/builder.service', () => ({
  listBuiltTools: mocks.listBuiltTools,
  listBuiltToolEditorViews: mocks.listBuiltToolEditorViews,
}));

import { GET } from './+server';

function event(query = '') {
  return {
    locals: {},
    url: new URL(`https://hub.example.test/api/gateway/query/custom-tools${query}`),
  } as Parameters<typeof GET>[0];
}

describe('custom tool list', () => {
  const live = { id: 'tool-1', scriptCode: '// live', status: 'published' };

  beforeEach(() => {
    vi.resetAllMocks();
    mocks.listBuiltTools.mockResolvedValue([live]);
    mocks.listBuiltToolEditorViews.mockResolvedValue([
      { ...live, scriptCode: '// draft', revision: 'draft-revision', hasDraft: true },
    ]);
  });

  it.each(['', '?status=published'])('returns live content to the loader (%s)', async (query) => {
    const result = await GET(event(query));
    expect(await result.json()).toEqual({
      tools: [expect.objectContaining({ scriptCode: '// live', status: 'published' })],
    });
    expect(mocks.listBuiltTools).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ tenantId: 'org-1' }),
      { status: 'published' },
    );
    expect(mocks.listBuiltToolEditorViews).not.toHaveBeenCalled();
  });

  it('checks tools view before disclosing an authoring snapshot', async () => {
    await expect(GET(event('?status=draft'))).rejects.toMatchObject({ status: 403 });
    expect(mocks.listBuiltToolEditorViews).not.toHaveBeenCalled();
  });

  it('includes the draft and its revision in the authorized authoring list', async () => {
    mocks.can.mockReturnValue(true);
    const result = await GET(event('?status=draft'));
    expect(await result.json()).toEqual({
      tools: [
        expect.objectContaining({
          scriptCode: '// draft',
          revision: 'draft-revision',
          hasDraft: true,
        }),
      ],
    });
    expect(mocks.listBuiltToolEditorViews).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ tenantId: 'org-1' }),
      true,
    );
    expect(mocks.listBuiltTools).not.toHaveBeenCalled();
  });
});
