import { error } from '@sveltejs/kit';
import { sql } from 'drizzle-orm';
import type { CoreCtx } from '$server/auth/core-ctx';
import { withOrgCore, type CoreTx } from '$server/db/with-org-core';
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

async function withPageStore<T>(ctx: CoreCtx, fn: (tx: CoreTx) => Promise<T>): Promise<T> {
  try {
    return await withOrgCore(ctx, fn);
  } catch (cause) {
    // Preview code can arrive before the separately approved schema. Never
    // present missing storage as an empty list, a missing page or a saved edit.
    let current: unknown = cause;
    for (let depth = 0; depth < 5 && current instanceof Error; depth += 1) {
      if ('code' in current && current.code === '42P01')
        error(503, 'Custom pages storage is unavailable');
      current = current.cause;
    }
    throw cause;
  }
}

export async function listCustomPages(ctx: CoreCtx): Promise<PageSummary[]> {
  return withPageStore(ctx, async (tx) =>
    pageSummary.array().parse(
      await tx.execute(sql`
    select ${summaryFields} from public.custom_pages
    where org_id = ${ctx.tenantId} order by created_at desc, id asc
  `),
    ),
  );
}

export async function loadCustomPage(ctx: CoreCtx, id: string): Promise<SavedPage | null> {
  return withPageStore(ctx, async (tx) => {
    const [result] = await tx.execute(sql`
      select ${pageFields} from public.custom_pages
      where org_id = ${ctx.tenantId} and id = ${id}::uuid
    `);
    return result ? savedPage.parse(result) : null;
  });
}

export async function createCustomPage(ctx: CoreCtx, title: string): Promise<SavedPage> {
  return withPageStore(ctx, async (tx) => {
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
  return withPageStore(ctx, async (tx) => {
    const [result] = await tx.execute(sql`
      update public.custom_pages
      set document = ${JSON.stringify(document)}::jsonb, revision = revision + 1, updated_at = now()
      where org_id = ${ctx.tenantId} and id = ${id}::uuid and revision = ${revision}
      returning ${pageFields}
    `);
    return result ? savedPage.parse(result) : null;
  });
}
