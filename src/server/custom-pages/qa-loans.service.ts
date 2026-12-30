import { randomBytes } from 'node:crypto';
import { error } from '@sveltejs/kit';
import { eq, sql } from 'drizzle-orm';
import { invalidateTags, tags } from '@minion-stack/cache';
import { customPagesEnabled } from '$lib/custom-pages/availability';
import {
  NAV_LIMITS,
  normalizeNavConfig,
  navPageKeys,
  type NavConfig,
  type NavPage,
} from '$lib/nav/custom-sections';
import type { CoreCtx } from '$server/auth/core-ctx';
import { shellCtx } from '$server/auth/dataset-ctx';
import { getOrgTransactionDb } from '$server/db/pg-client';
import { appNavConfig } from '$server/db/pg-schema/nav-config';
import { withOrgCore, withOrgCoreTransaction, type CoreTx } from '$server/db/with-org-core';
import { isLoopbackRequestUrl } from '$server/dev-backend';
import { lockNavigationPolicy } from '$server/services/nav-policy-lock';
import { resolveFreshCapabilitiesReadOnlyInTransaction } from '$server/services/rbac.service';
import { isSimulating } from '$server/auth/effective-authority';
import {
  QA_LOANS_ARTIFACT,
  QA_LOANS_MODULE,
  QA_LOANS_PATH,
  QA_LOANS_RELEASE,
  QA_LOANS_TITLE,
  isApprovedQaLoansInstall,
  isSupportedQaLoansRelease,
} from './qa-loans-release';
import { loadCustomPage } from './pages.service';

interface Install extends Record<string, unknown> {
  page_id: string;
  nav_id: string;
  visibility: 'shown' | 'hidden';
  version: string;
  digest: string;
  approved_by: string;
  approved_at: Date;
  revoked_at: Date | null;
  offered_version: string | null;
  offered_digest: string | null;
}

const navKey = 'home';

export function isQaLoansFixtureBackend(locals: App.Locals): boolean {
  return (
    locals.backend === 'dev' &&
    new URL(process.env.SUPABASE_DB_URL ?? 'http://localhost').pathname === '/loans_pack_qa'
  );
}

export function qaLoansAvailable(locals: App.Locals, url: URL): boolean {
  return (
    process.env.HUB_QA_LOANS_PACK === '1' &&
    !customPagesEnabled() &&
    isQaLoansFixtureBackend(locals) &&
    isLoopbackRequestUrl(url)
  );
}

export function withoutQaLoansEntries(config: NavConfig): NavConfig {
  const entries = config.builtinSections[navKey];
  if (!entries?.some((entry) => entry.target.startsWith(QA_LOANS_PATH + '/'))) return config;
  return {
    ...config,
    builtinSections: {
      ...config.builtinSections,
      [navKey]: entries.filter((entry) => !entry.target.startsWith(QA_LOANS_PATH + '/')),
    },
  };
}

// TODO(handoff): Replace the disposable adapter with the shared install writer and
// Off service after their runtime contracts land (Feature #2021, Hub Task #1727).
async function readInstall(tx: CoreTx, ctx: CoreCtx): Promise<Install | undefined> {
  const [row] = await tx.execute<Install>(sql`
    select page_id::text, nav_id, visibility, version, digest, approved_by, approved_at, revoked_at,
           offered_version, offered_digest
    from loans_fixture.installs where org_id = ${ctx.tenantId} and module_id = ${QA_LOANS_MODULE}
  `);
  return row;
}

async function readMenu(tx: CoreTx, orgId: string): Promise<NavConfig> {
  const [row] = await tx
    .select({ value: appNavConfig.value })
    .from(appNavConfig)
    .where(eq(appNavConfig.orgId, orgId));
  return normalizeNavConfig(row?.value);
}

/** Keep the installed entry and its grant key when replacing the editable menu under its lock. */
export async function preserveQaLoansEntry(tx: CoreTx, ctx: CoreCtx, config: NavConfig) {
  const current = await readMenu(tx, ctx.tenantId);
  if (withoutQaLoansEntries(current) === current) return config;
  const install = await readInstall(tx, ctx);
  const entry = current.builtinSections[navKey]?.find((page) => page.id === install?.nav_id);
  if (!install || !entry || entry.target !== QA_LOANS_PATH + '/' + install.page_id)
    error(409, 'The pack menu changed.');
  const pages = config.builtinSections[navKey] ?? [];
  if (pages.length >= NAV_LIMITS.pages) error(409, 'The menu is full.');
  if (
    config.sections.some((section) => section.id === entry.id) ||
    navPageKeys(config).some((page) => page.key === 'page:' + entry.id)
  )
    error(409, 'A menu ID is already in use.');
  return { ...config, builtinSections: { ...config.builtinSections, [navKey]: [...pages, entry] } };
}

export async function readQaLoansOffer(ctx: CoreCtx) {
  const install = await withOrgCore(ctx, (tx) => readInstall(tx, ctx));
  return {
    release: QA_LOANS_RELEASE,
    offeredRelease:
      install && install.offered_version !== null && install.offered_digest !== null
        ? { version: install.offered_version, digest: install.offered_digest }
        : null,
    visibility: install?.visibility ?? null,
    supported: !!install && isSupportedQaLoansRelease(install),
  };
}

export async function setQaLoansVisibility(
  ctx: CoreCtx,
  operation: 'apply' | 'remove' | 'restore',
  exactDigest: FormDataEntryValue | null,
  exactVersion: FormDataEntryValue | null,
) {
  const actor = ctx.profileId;
  if (!actor) error(403, 'Forbidden');
  if (exactDigest !== QA_LOANS_RELEASE.digest || exactVersion !== QA_LOANS_RELEASE.version)
    error(409, 'The offer changed.');

  await getOrgTransactionDb(ctx.db).transaction(async (tx) => {
    await lockNavigationPolicy(tx, ctx.tenantId);
    await withOrgCoreTransaction(ctx, tx, async (scoped) => {
      const current = await readInstall(scoped, ctx);
      const config = await readMenu(scoped, ctx.tenantId);
      const pages = config.builtinSections[navKey] ?? [];
      if (current && operation !== 'remove' && !isSupportedQaLoansRelease(current))
        error(409, 'The approved release is unavailable.');
      if (!current && operation !== 'apply') error(404, 'Not found');
      if (current && operation === 'apply') return;

      const currentEntry = pages.find((entry) => entry.id === current?.nav_id);
      if (current && currentEntry?.target !== QA_LOANS_PATH + '/' + current.page_id)
        error(409, 'The pack menu changed.');
      if (current?.visibility === (operation === 'remove' ? 'hidden' : 'shown')) return;

      let entry: NavPage;
      if (current && currentEntry) {
        const { hidden: _hidden, ...visibleEntry } = currentEntry;
        entry = operation === 'remove' ? { ...visibleEntry, hidden: true } : visibleEntry;
        await scoped.execute(sql`
          update loans_fixture.installs set visibility = ${operation === 'remove' ? 'hidden' : 'shown'}
          where org_id = ${ctx.tenantId} and module_id = ${QA_LOANS_MODULE}
        `);
      } else {
        const used = new Set([
          ...config.sections.map((section) => section.id),
          ...navPageKeys(config).map(({ key }) => key.slice('page:'.length)),
        ]);
        if (pages.length >= NAV_LIMITS.pages) error(409, 'The menu is full.');
        let navId = randomBytes(3).toString('hex');
        while (used.has(navId)) navId = randomBytes(3).toString('hex');
        const [page] = await scoped.execute<{ id: string }>(sql`
          insert into public.custom_pages (org_id, created_by, title, document)
          values (${ctx.tenantId}, ${actor}::uuid, ${QA_LOANS_TITLE}, ${QA_LOANS_ARTIFACT}::jsonb)
          returning id::text
        `);
        if (!page) throw new Error('The fixture page was not created.');
        entry = {
          id: navId,
          kind: 'link',
          slug: QA_LOANS_MODULE,
          label: QA_LOANS_TITLE,
          target: QA_LOANS_PATH + '/' + page.id,
        };
        await scoped.execute(sql`
          insert into loans_fixture.installs
            (org_id, module_id, page_id, nav_id, visibility, version, digest, approved_by, installed_by)
          values
            (${ctx.tenantId}, ${QA_LOANS_MODULE}, ${page.id}::uuid, ${navId}, 'shown',
             ${QA_LOANS_RELEASE.version}, ${QA_LOANS_RELEASE.digest}, ${actor}::uuid, ${actor}::uuid)
        `);
      }
      const next: NavConfig = {
        ...config,
        builtinSections: {
          ...config.builtinSections,
          [navKey]: current
            ? pages.map((item) => (item.id === entry.id ? entry : item))
            : [...pages, entry],
        },
      };
      await scoped
        .insert(appNavConfig)
        .values({ orgId: ctx.tenantId, value: next })
        .onConflictDoUpdate({
          target: appNavConfig.orgId,
          set: { value: next, updatedAt: new Date() },
        });
    });
  });
  await invalidateTags(tags.tenantDomain(ctx.tenantId, 'settings')).catch(() => undefined);
}

export async function getQaLoansEntry(locals: App.Locals, url: URL) {
  const profile = locals.user?.supabaseId;
  if (!qaLoansAvailable(locals, url) || !profile) return null;
  const ctx = await shellCtx(locals);
  if (!ctx) return null;
  try {
    return await getOrgTransactionDb(ctx.db).transaction(
      (tx) =>
        withOrgCoreTransaction(ctx, tx, async (tx) => {
          const install = await readInstall(tx, ctx);
          if (!install || !isApprovedQaLoansInstall(install)) return null;
          const config = await readMenu(tx, ctx.tenantId);
          const entry = config.builtinSections[navKey]?.find((page) => page.id === install.nav_id);
          if (!entry || entry.hidden || entry.target !== QA_LOANS_PATH + '/' + install.page_id)
            return null;
          const [stored] = await tx.execute(sql`
        select id from public.custom_pages where org_id = ${ctx.tenantId}
          and id = ${install.page_id}::uuid and document = ${QA_LOANS_ARTIFACT}::jsonb
      `);
          if (!stored) return null;
          const access = await resolveFreshCapabilitiesReadOnlyInTransaction(
            tx,
            ctx.tenantId,
            profile,
          );
          const bypass = locals.user?.role === 'admin' && !isSimulating();
          if (!bypass && access.capabilities.explicitView('page:' + install.nav_id) !== true)
            return null;
          const [finance] = await tx.execute<{ enabled: boolean }>(sql`
        select enabled from app_modules where org_id = ${ctx.tenantId} and module_id = 'finances'
      `);
          return {
            ctx,
            id: install.page_id,
            href: entry.target,
            label: entry.label,
            canReadFinance:
              finance?.enabled !== false && (bypass || access.capabilities.can('finance', 'view')),
          };
        }),
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
  } catch {
    return null;
  }
}

export async function requireQaLoansPage(locals: App.Locals, url: URL, pageId: string) {
  const entry = await getQaLoansEntry(locals, url);
  if (!entry || entry.id !== pageId) error(404, 'Not found');
  const page = await loadCustomPage(entry.ctx, entry.id);
  if (!page) error(404, 'Not found');
  return { ctx: entry.ctx, page, canReadFinance: entry.canReadFinance };
}
