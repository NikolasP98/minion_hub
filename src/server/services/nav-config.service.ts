import { eq } from 'drizzle-orm';
import { invalidateTags, tags } from '@minion-stack/cache';
import { versionedRead } from './org-data-version';
import { withOrgCore, withOrgCoreTransaction } from '$server/db/with-org-core';
import type { CoreCtx } from '$server/auth/core-ctx';
import { appNavConfig } from '$server/db/pg-schema/nav-config';
import { normalizeNavConfig, navPageKeys, type NavConfig } from '$lib/nav/custom-sections';
import { preserveQaLoansEntry } from '$server/custom-pages/qa-loans.service';
import { lockNavigationPolicy } from './nav-policy-lock';

/**
 * The org's custom-navigation document (see `$lib/nav/custom-sections.ts`).
 * Read on every app-layout load, so it is kept per data version of the org's `shell`
 * domain (org-data-version.ts); a missing row is `EMPTY_NAV_CONFIG`. Never load-bearing: callers
 * fail soft to the empty config.
 *
 * Opens its OWN withOrgCore transaction — never call from inside another one
 * (single-connection RLS pool, see crm-settings.service.ts).
 */
export async function readNavConfig(ctx: CoreCtx): Promise<NavConfig> {
  return versionedRead(ctx.tenantId, ['shell'], 'nav-config', async () =>
    withOrgCore(ctx, async (tx) => {
      const [row] = await tx
        .select({ value: appNavConfig.value })
        .from(appNavConfig)
        .where(eq(appNavConfig.orgId, ctx.tenantId))
        .limit(1);
      return normalizeNavConfig(row?.value);
    }),
  );
}

/** Replace and prune atomically under the same lock as contextual/legacy policy writes. */
export async function writeNavConfig(
  ctx: CoreCtx,
  config: NavConfig,
  keepQaLoansEntry = false,
): Promise<NavConfig> {
  // TODO(handoff): use getOrgTransactionDb(ctx.db).transaction here (pg-pool.ts requires the RLS client for SET LOCAL).
  await ctx.db.transaction(async (tx) => {
    await lockNavigationPolicy(tx, ctx.tenantId);
    // Preserve non-bypass RLS on the navigation document while the privileged
    // outer transaction serializes catalog/policy administration. Both phases
    // commit together; nested scope restoration is owned by the shared helper.
    const stored = await withOrgCoreTransaction(ctx, tx, async (scoped) => {
      const next = keepQaLoansEntry ? await preserveQaLoansEntry(scoped, ctx, config) : config;
      await scoped
        .insert(appNavConfig)
        .values({ orgId: ctx.tenantId, value: next })
        .onConflictDoUpdate({
          target: appNavConfig.orgId,
          set: { value: next, updatedAt: new Date() },
        });
      return next;
    });
    const { pruneRemovedNavigationPolicies, assertOrganizationAccessRecoverableDrizzle } =
      await import('./section-access.service');
    await pruneRemovedNavigationPolicies(tx, ctx, [
      ...navPageKeys(stored).map((page) => page.key),
      ...stored.sections.map((section) => `section:${section.id}`),
    ]);
    await assertOrganizationAccessRecoverableDrizzle(tx, ctx.tenantId);
  });
  // The document and policy cleanup have committed. Failure to invalidate is a
  // read-repair problem; never encourage resubmitting a durable whole-nav save.
  try {
    await invalidateTags(tags.tenantDomain(ctx.tenantId, 'settings'));
  } catch {
    console.warn('[nav-config] committed; navigation refresh required');
  }
  return config;
}
