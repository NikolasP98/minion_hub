import { and, eq, isNull } from 'drizzle-orm';
import { withOrgCore } from '$server/db/with-org-core';
import { appNotifications } from '$server/db/pg-inbox-schema';
import type { CoreCtx } from '$server/auth/core-ctx';
import { lowStockInTx } from '../../stock-low';
import type { Rule, RuleResult } from './types';

// shortcut: see appointment-overdue.ts — fixed Spanish strings, no per-viewer locale.
function title(itemName: string): string {
  return `Stock bajo: ${itemName}`;
}
function body(warehouseName: string, qty: string, reorderLevel: string): string {
  return `${warehouseName} · ${qty} / umbral ${reorderLevel}`;
}

/** Composite subject id — `stk_bins` has no single-column PK (org, item, warehouse). */
function binSubjectId(itemId: string, warehouseId: string): string {
  return `${itemId}:${warehouseId}`;
}

export const stockLowRule: Rule = {
  key: 'stock.low',
  toggleId: 'stock',
  async evaluate(ctx: CoreCtx, _now: Date): Promise<RuleResult> {
    return withOrgCore(ctx, async (tx) => {
      const low = await lowStockInTx(tx, ctx.tenantId);

      const upserts: RuleResult['upserts'] = low.map((b) => ({
        scope: 'role',
        orgId: ctx.tenantId,
        capability: 'stock:manage',
        kind: 'stock.low',
        severity: 'warning',
        title: title(b.itemName),
        body: body(b.warehouseName, b.qty, b.reorderLevel),
        href: `/stock/items?item=${b.itemId}`,
        subjectType: 'stk_bin',
        subjectId: binSubjectId(b.itemId, b.warehouseId),
        dedupeKey: `stock-low:${ctx.tenantId}:${binSubjectId(b.itemId, b.warehouseId)}`,
      }));

      // Resolve: a previously-fired bin resolves once it's restocked above the
      // reorder level, the reorder policy is cleared, the item is archived or
      // its warehouse is no longer the default one — re-check directly rather than diffing against `upserts`.
      const existing = await tx
        .select({ dedupeKey: appNotifications.dedupeKey, subjectId: appNotifications.subjectId })
        .from(appNotifications)
        .where(
          and(
            eq(appNotifications.kind, 'stock.low'),
            eq(appNotifications.orgId, ctx.tenantId),
            isNull(appNotifications.resolvedAt),
          ),
        );
      if (existing.length === 0) return { upserts, resolve: [] };

      const stillLow = new Set(low.map((b) => binSubjectId(b.itemId, b.warehouseId)));
      const resolve = existing
        .filter((r) => !r.subjectId || !stillLow.has(r.subjectId))
        .map((r) => r.dedupeKey)
        .filter((k): k is string => Boolean(k));
      return { upserts, resolve };
    });
  },
};
