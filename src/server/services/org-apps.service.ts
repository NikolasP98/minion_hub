import { and, eq } from 'drizzle-orm';
import { cached, invalidateTags, keys, tags } from '@minion-stack/cache';
import type { CoreCtx } from '$server/auth/core-ctx';
import { orgApps } from '$server/db/pg-schema/org-apps';
import { withOrgCore } from '$server/db/with-org-core';

const appsTags = (orgId: string) => tags.tenantDomain(orgId, 'apps');

/** App snapshot for pages and navigation only. Missing or unreadable is unchecked in P1. */
export async function listOrgApps(ctx: CoreCtx): Promise<readonly string[] | undefined> {
  const { tenantId } = ctx;
  try {
    const apps = await cached(
      keys.hub('org-apps', { t: tenantId }),
      { ttl: '5m', swr: '1m', tags: [...appsTags(tenantId)] },
      async () => {
        const rows = await withOrgCore(ctx, (tx) =>
          tx.select({ app: orgApps.app }).from(orgApps).where(eq(orgApps.orgId, tenantId)),
        );
        return rows.map((row) => row.app);
      },
    );
    if (apps.length) return apps;
    // TODO(handoff): treat empty as a valid install state when P3 enables it (proposals/2026-11-26-hub-apps-clinic-package.md).
    console.warn('[org-apps] empty', { orgId: tenantId });
  } catch {
    console.warn('[org-apps] unreadable', { orgId: tenantId });
  }
  return undefined;
}

/** Internal and idempotent. Invalidate only after the scoped write has committed. */
export async function setOrgApp(
  ctx: CoreCtx,
  app: string,
  present: boolean,
  addedBy?: string,
): Promise<void> {
  await withOrgCore(ctx, async (tx) => {
    if (present) {
      await tx.insert(orgApps).values({ orgId: ctx.tenantId, app, addedBy }).onConflictDoNothing();
    } else {
      await tx.delete(orgApps).where(and(eq(orgApps.orgId, ctx.tenantId), eq(orgApps.app, app)));
    }
  });
  // tenantDomain also registers an org-wide and a cross-org tag for broader
  // invalidation. An app mutation should evict only this org's app snapshot.
  const [orgAppsTag] = appsTags(ctx.tenantId);
  await invalidateTags([orgAppsTag]);
}
