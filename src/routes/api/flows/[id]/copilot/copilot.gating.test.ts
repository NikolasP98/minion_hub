import { describe, it, expect, vi } from 'vitest';

vi.mock('ai', () => ({
  generateText: vi.fn(async () => ({ text: 'done', steps: [] })),
  tool: (def: unknown) => def,
  stepCountIs: () => ({}),
  // `$server/llm` now wraps every model in usage-recording middleware.
  wrapLanguageModel: ({ model }: { model: unknown }) => model,
}));
vi.mock('@ai-sdk/openai', () => ({ createOpenAI: () => () => ({}) }));
vi.mock('$env/dynamic/private', () => ({ env: { OPENROUTER_API_KEY: 'k' } }));

const flowRow = {
  id: 'f1',
  userId: 'owner1',
  tenantId: 'org1',
  updatedAt: 11,
  nodes: '[]',
  edges: '[]',
};
vi.mock('$server/db/with-org-core', () => ({
  withOrgCore: (_s: unknown, fn: (t: unknown) => unknown) =>
    fn({ select: () => ({ from: () => ({ where: () => Promise.resolve([flowRow]) }) }) }),
}));
vi.mock('$server/db/pg-client', () => ({ getCoreDb: () => ({}) }));
vi.mock('$server/auth/core-ctx', () => ({
  requireCoreCtx: async () => ({ tenantId: 'org1', profileId: 'p1' }),
}));

import { POST } from './+server';

const call = (
  body: object,
  user: { id: string; role: string },
  expectedOrg = 'org1',
  expectedActor = user.id,
) =>
  POST({
    request: new Request('https://fixture.invalid/api/flows/f1/copilot', {
      method: 'POST',
      headers: { 'x-hub-flow-org': expectedOrg, 'x-hub-flow-actor': expectedActor },
      body: JSON.stringify(body),
    }),
    params: { id: 'f1' },
    locals: { user },
  } as Parameters<typeof POST>[0]);

describe('copilot endpoint gating', () => {
  it('403 for non-admin non-owner', async () => {
    await expect(call({ messages: [] }, { id: 'other', role: 'member' })).rejects.toMatchObject({
      status: 403,
    });
  });
  it('refuses a captured organization different from the resolved one', async () => {
    await expect(call({}, { id: 'owner1', role: 'member' }, 'org2')).rejects.toMatchObject({
      status: 409,
    });
  });
  it('refuses a captured actor different from the authenticated user', async () => {
    await expect(call({}, { id: 'owner1', role: 'member' }, 'org1', 'other')).rejects.toMatchObject(
      { status: 409 },
    );
  });
  it('allows the flow owner', async () => {
    const res = await call(
      { messages: [{ role: 'user', content: 'hi' }] },
      { id: 'owner1', role: 'member' },
    );
    expect(await res.json()).toMatchObject({ baseUpdatedAt: 11 });
  });
  it('allows an admin', async () => {
    const res = await call(
      { messages: [{ role: 'user', content: 'hi' }] },
      { id: 'x', role: 'admin' },
    );
    expect(res.status).toBeLessThan(400);
  });
});
