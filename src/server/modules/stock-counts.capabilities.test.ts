import { describe, expect, it, vi } from 'vitest';
import { stockCountRelationships } from '$lib/stock/physical-count-contracts';
const calls = vi.hoisted(() => ({ read: vi.fn(), confirm: vi.fn() }));
vi.mock('$server/services/stock-physical-counts', () => ({
  getCountOccurrence: calls.read,
  confirmPhysicalCount: calls.confirm,
}));
import { stockCountReadV1, stockCountConfirmV1 } from './stock-counts.capabilities';
import type { CoreCtx } from '$server/auth/core-ctx';

describe('Stock count direct capability providers', () => {
  it('matches the manifest declaration and executes the scoped query and command', async () => {
    for (const provider of [stockCountReadV1, stockCountConfirmV1])
      expect(
        stockCountRelationships.capabilities.some(
          (c) => c.id === provider.id && c.version === provider.version,
        ),
      ).toBe(true);
    const ctx = { tenantId: 'scoped' } as CoreCtx;
    await stockCountReadV1.execute(ctx, 'id');
    expect(calls.read).toHaveBeenCalledWith(ctx, 'id');
    const input = {
      revision: 1,
      entries: [],
      observedAt: '2026-12-01T00:00:00Z',
      confirm: true as const,
    };
    await stockCountConfirmV1.execute(ctx, 'id', input);
    expect(calls.confirm).toHaveBeenCalledWith(ctx, 'id', input);
  });
});
