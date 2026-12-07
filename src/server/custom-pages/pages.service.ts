import { sql } from 'drizzle-orm';
import type { CoreCtx } from '$server/auth/core-ctx';
import { withOrgCore } from '$server/db/with-org-core';
import {
  emptyDocument,
  pageSummary,
  savedPage,
  type CustomPageDocument,
  type SavedPage,
  type PageSummary,
} from '$lib/custom-pages/document';

const summaryFields = sql`id::text, title, revision`;
const pageFields = sql`${summaryFields}, document`;

export async function listCustomPages(ctx: CoreCtx): Promise<PageSummary[]> {
  return withOrgCore(ctx, async (tx) =>
    pageSummary.array().parse(
      await tx.execute(sql`
    select ${summaryFields} from public.custom_pages
    where org_id = ${ctx.tenantId} order by created_at desc, id asc
  `),
    ),
  );
}

export async function loadCustomPage(ctx: CoreCtx, id: string): Promise<SavedPage | null> {
  return withOrgCore(ctx, async (tx) => {
    const [result] = await tx.execute(sql`
      select ${pageFields} from public.custom_pages
      where org_id = ${ctx.tenantId} and id = ${id}::uuid
    `);
    return result ? savedPage.parse(result) : null;
  });
}

export async function createCustomPage(ctx: CoreCtx, title: string): Promise<SavedPage> {
  return withOrgCore(ctx, async (tx) => {
    const [result] = await tx.execute(sql`
      insert into public.custom_pages (org_id, created_by, title, document)
      values (${ctx.tenantId}, ${ctx.profileId ?? null}::uuid, ${title},
        ${JSON.stringify(emptyDocument)}::jsonb)
      returning ${pageFields}
    `);
    return savedPage.parse(result);
  });
}

/** Compare-and-swap is atomic even if a second viewer commits after validation. */
export async function commitCustomPage(
  ctx: CoreCtx,
  id: string,
  revision: number,
  document: CustomPageDocument,
): Promise<SavedPage | null> {
  return withOrgCore(ctx, async (tx) => {
    const [result] = await tx.execute(sql`
      update public.custom_pages
      set document = ${JSON.stringify(document)}::jsonb, revision = revision + 1, updated_at = now()
      where org_id = ${ctx.tenantId} and id = ${id}::uuid and revision = ${revision}
      returning ${pageFields}
    `);
    return result ? savedPage.parse(result) : null;
  });
}
