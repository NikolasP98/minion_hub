import { readFile } from 'node:fs/promises';
import postgres from 'postgres';
import { emptyDocument } from '../../src/lib/custom-pages/document';
import { CUSTOM_PAGE_CAPTURE_ID } from '../../src/lib/routes/capture-fixtures';
import { validateQaDatabaseUrl } from './qa-database-guard';

export const CUSTOM_PAGE_CAPTURE_TITLE = 'Audit blank custom page';
export const CUSTOM_PAGES_REVIEW_DDL = new URL(
  '../../docs/custom-pages/custom-pages.expand.review.sql',
  import.meta.url,
);

/** The same blank revision used by native qualification and the UI audit. */
export async function seedCustomPageCapture(
  tx: postgres.TransactionSql,
  orgId: string,
  profileId: string,
) {
  await tx`select set_config('role', 'app_ledger', true),
    set_config('app.current_org_id', ${orgId}, true),
    set_config('app.current_profile_id', ${profileId}, true)`;
  await tx`insert into public.custom_pages (id, org_id, created_by, title, document)
    values (${CUSTOM_PAGE_CAPTURE_ID}, ${orgId}, ${profileId},
      ${CUSTOM_PAGE_CAPTURE_TITLE}, ${tx.json(emptyDocument)})
    on conflict (id) do nothing`;
  const [row] = await tx<{ matches: boolean }[]>`select
      title = ${CUSTOM_PAGE_CAPTURE_TITLE} and revision = 1
        and document = ${tx.json(emptyDocument)} as matches
    from public.custom_pages where org_id = ${orgId} and id = ${CUSTOM_PAGE_CAPTURE_ID}`;
  if (!row?.matches) throw new Error('Expected the reserved audit page to be blank at revision 1');
}

/** Never runs from app startup or the migration runner. Explicit capture setup only. */
export async function provisionCustomPageCapture(
  rawDbUrl: string | undefined,
  orgId: string,
  profileId: string,
) {
  const url = validateQaDatabaseUrl(rawDbUrl);
  const db = postgres(url.href, { max: 1, connect_timeout: 5, prepare: false });
  try {
    const [identity] = await db<{ marker: string | null }[]>`
      select shobj_description(oid, 'pg_database') as marker
      from pg_database where datname = current_database()`;
    if (identity?.marker !== 'minion-hub-qa:v1') {
      throw new Error('Custom-page capture requires a marked loopback QA database');
    }
    await db.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(hashtext('minion-qa-custom-page-capture'))`;
      const [state] = await tx<{ exists: boolean }[]>`
        select to_regclass('public.custom_pages') is not null as exists`;
      if (!state?.exists) await tx.unsafe(await readFile(CUSTOM_PAGES_REVIEW_DDL, 'utf8'));
      await seedCustomPageCapture(tx, orgId, profileId);
    });
  } finally {
    await db.end({ timeout: 5 });
  }
}
