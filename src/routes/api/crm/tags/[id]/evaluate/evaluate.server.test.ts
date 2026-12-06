import { describe, it, expect, vi, beforeEach } from 'vitest';

const generateObject = vi.hoisted(() => vi.fn());
const applyTagBulk = vi.hoisted(() =>
  vi.fn(async (_c: unknown, _t: string, ids: string[]) => ids.length),
);

vi.mock('ai', () => ({ generateObject }));
vi.mock('$server/llm', () => ({ getOpenRouterModel: () => ({}) }));
vi.mock('$env/dynamic/private', () => ({ env: { OPENROUTER_API_KEY: 'k' } }));
vi.mock('$server/auth/core-ctx', () => ({ getCoreCtx: async () => ({ tenantId: 'org1' }) }));
vi.mock('$server/services/entitlements.service', () => ({ requireFeature: async () => {} }));
vi.mock('$server/services/crm-contacts.service', () => ({
  getTag: async () => ({
    id: 't1',
    kind: 'ai',
    name: 'Fillers',
    rule: { description: 'asks about fillers' },
  }),
  // 20 candidates = two model batches (15 + 5).
  getAiTagCandidates: async () =>
    Array.from({ length: 20 }, (_, i) => ({ contactId: `c${i}`, name: null, snippets: ['hola'] })),
  applyTagBulk,
}));

import { POST } from './+server';

const call = () => POST({ locals: {}, params: { id: 't1' } } as never);

describe('AI tag evaluate', () => {
  beforeEach(() => {
    generateObject.mockReset();
    applyTagBulk.mockClear();
  });

  it('answers 502 instead of "applied 0 of N" when every batch fails', async () => {
    generateObject.mockRejectedValue(new Error('model retired'));
    await expect(call()).rejects.toMatchObject({ status: 502 });
    expect(applyTagBulk).not.toHaveBeenCalled();
  });

  it('reports the contacts of a failed batch as failed, not as evaluated', async () => {
    generateObject
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce({ object: [{ i: 0, qualifies: true }] });
    const r = await (await call()).json();
    expect(r).toMatchObject({ evaluated: 5, failed: 15, matched: 1, applied: 1 });
  });
});
