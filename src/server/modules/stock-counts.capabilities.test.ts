import { describe, expect, it, vi } from 'vitest';
import { stockCountRelationships } from '$lib/stock/physical-count-contracts';
const calls = vi.hoisted(() => ({
  read: vi.fn(),
  confirm: vi.fn(),
  reconcile: vi.fn(),
  execute: vi.fn(),
}));
vi.mock('$server/services/stock-physical-counts', () => ({
  getCountOccurrence: calls.read,
  confirmPhysicalCount: calls.confirm,
  reconcilePhysicalCounts: calls.reconcile,
}));
import {
  stockCountReadV1,
  stockCountConfirmV1,
  stockCountReconcileV1,
  stockCountScheduledOrgsV1,
} from './stock-counts.capabilities';
import {
  countNoticeProjectV1,
  countNoticeResolveV1,
} from '$server/services/inbox/count-observations';
import { countNotificationRelationships } from '$lib/stock/physical-count-contracts';
import type { CoreCtx } from '$server/auth/core-ctx';

describe('Stock count direct capability providers', () => {
  it('matches the manifest declaration and executes the scoped query and command', async () => {
    const providers = [
      stockCountReadV1,
      stockCountConfirmV1,
      stockCountReconcileV1,
      stockCountScheduledOrgsV1,
    ];
    // Every declared capability has a provider and the reverse, so no link stays undeclared.
    expect(providers.map((p) => p.id).sort()).toEqual(
      stockCountRelationships.capabilities.map((c) => c.id).sort(),
    );
    expect([countNoticeProjectV1, countNoticeResolveV1].map((p) => p.id).sort()).toEqual(
      countNotificationRelationships.capabilities.map((c) => c.id).sort(),
    );
    for (const provider of providers)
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
    const now = new Date('2026-12-01T00:00:00Z');
    await stockCountReconcileV1.execute(ctx, now);
    expect(calls.reconcile).toHaveBeenCalledWith(ctx, now);
    calls.execute.mockResolvedValue([{ org_id: 'a' }, { org_id: 'b' }]);
    expect(await stockCountScheduledOrgsV1.execute({ execute: calls.execute } as never)).toEqual([
      'a',
      'b',
    ]);
  });
});
