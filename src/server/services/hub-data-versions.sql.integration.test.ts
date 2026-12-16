import { readFileSync } from 'node:fs';
import { testDatabaseUrl } from '$server/test-utils/test-db-url';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const databaseUrl = testDatabaseUrl();

if (process.env.REQUIRE_CRM_ACTIVITY_ROLLUP_POSTGRES && !databaseUrl) {
  throw new Error(
    'REQUIRE_CRM_ACTIVITY_ROLLUP_POSTGRES is set but SUPABASE_DB_URL is empty — the data version suite requires PostgreSQL.',
  );
}

const client = databaseUrl
  ? postgres(databaseUrl, { max: 1, prepare: false, idle_timeout: 5, connect_timeout: 10 })
  : null;
const schema = `hub_versions_${process.pid}_${Math.random().toString(36).slice(2)}`;
const orgA = '00000000-0000-4000-8000-00000000000a';
const orgB = '00000000-0000-4000-8000-00000000000b';

/** Every table whose writes must make the next cached read fresh (src/server/services/org-data-version.ts). */
const WRITE_PATHS = {
  shell: ['app_modules', 'org_apps', 'app_nav_config', 'app_table_config'],
  catalog: [
    'fin_products',
    'fin_product_components',
    'stk_consumption',
    'stk_items',
    'pos_settings',
  ],
  scheduling: [
    'sched_resources',
    'sched_schedules',
    'sched_availability',
    'sched_event_types',
    'sched_event_type_resources',
    'sched_event_kinds',
  ],
} as const;
const cases = Object.entries(WRITE_PATHS).flatMap(([domain, tables]) =>
  tables.map((table) => ({ domain, table })),
);

function migrationForTestSchema(): string[] {
  const source = readFileSync(
    new URL('../../../supabase/migrations/20261217120000_hub_data_versions.sql', import.meta.url),
    'utf8',
  );
  return source
    .replaceAll('public.', `"${schema}".`)
    .replaceAll('set search_path = public, pg_temp', `set search_path = "${schema}", pg_temp`)
    .split('--> statement-breakpoint')
    .map((statement) => statement.replace(/^(\s*--[^\n]*\n)+/u, '').trim())
    .filter(Boolean)
    .filter(
      (statement) =>
        !/^(grant|revoke)\s/iu.test(statement) &&
        !/^alter table .* row level security/isu.test(statement) &&
        !/^(drop|create) policy/iu.test(statement),
    );
}

async function versions(): Promise<Record<string, number>> {
  const rows = await client!.unsafe<{ org_id: string; domain: string; version: string }[]>(
    'select org_id, domain, version from hub_data_versions',
  );
  return Object.fromEntries(rows.map((r) => [`${r.org_id}/${r.domain}`, Number(r.version)]));
}

describe.runIf(Boolean(databaseUrl))('hub_data_versions migration', () => {
  beforeAll(async () => {
    await client!.unsafe(`create schema "${schema}"`);
    await client!.unsafe(`set search_path to "${schema}"`);
    for (const { table } of cases) {
      // org_apps keys orgs by uuid; the others by text. The trigger reads both.
      const orgType = table === 'org_apps' ? 'uuid' : 'text';
      await client!.unsafe(
        `create table ${table} (id serial primary key, org_id ${orgType} not null, v int)`,
      );
    }
    for (const statement of migrationForTestSchema()) await client!.unsafe(statement);
  }, 30_000);

  afterAll(async () => {
    if (!client) return;
    await client.unsafe(`drop schema if exists "${schema}" cascade`);
    await client.end({ timeout: 5 });
  });

  it.each(cases)(
    '$table: insert, update and delete each bump $domain once',
    async ({ table, domain }) => {
      const key = `${orgA}/${domain}`;
      const start = (await versions())[key] ?? 0;
      const [{ id }] = await client!.unsafe<{ id: number }[]>(
        `insert into ${table} (org_id, v) values ($1, 1) returning id`,
        [orgA],
      );
      expect((await versions())[key]).toBe(start + 1);
      await client!.unsafe(`update ${table} set v = 2 where id = $1`, [id]);
      expect((await versions())[key]).toBe(start + 2);
      await client!.unsafe(`delete from ${table} where id = $1`, [id]);
      expect((await versions())[key]).toBe(start + 3);
    },
  );

  it('bumps once per transaction, at commit, and never on rollback', async () => {
    const key = `${orgA}/catalog`;
    const start = (await versions())[key] ?? 0;
    await client!.begin(async (tx) => {
      await tx.unsafe(`insert into fin_products (org_id, v) values ($1, 1), ($1, 2)`, [orgA]);
      await tx.unsafe(`update fin_products set v = v + 1 where org_id = $1`, [orgA]);
      await tx.unsafe(`insert into stk_items (org_id, v) values ($1, 1)`, [orgA]);
      const [inside] = await tx.unsafe<{ version: string }[]>(
        `select version from hub_data_versions where org_id = $1 and domain = 'catalog'`,
        [orgA],
      );
      expect(Number(inside?.version ?? 0)).toBe(start); // deferred: nothing visible before commit
    });
    expect((await versions())[key]).toBe(start + 1);

    await client!
      .begin(async (tx) => {
        await tx.unsafe(`insert into fin_products (org_id, v) values ($1, 9)`, [orgA]);
        throw Error('rollback');
      })
      .catch(() => {});
    expect((await versions())[key]).toBe(start + 1);
  });

  it('keeps orgs apart and bumps both sides when a row changes org', async () => {
    const before = await versions();
    const [{ id }] = await client!.unsafe<{ id: number }[]>(
      `insert into sched_resources (org_id, v) values ($1, 1) returning id`,
      [orgA],
    );
    const afterInsert = await versions();
    expect(afterInsert[`${orgB}/scheduling`]).toBe(before[`${orgB}/scheduling`]);
    await client!.unsafe(`update sched_resources set org_id = $1 where id = $2`, [orgB, id]);
    const afterMove = await versions();
    expect(afterMove[`${orgA}/scheduling`]).toBe(afterInsert[`${orgA}/scheduling`] + 1);
    expect(afterMove[`${orgB}/scheduling`]).toBe((before[`${orgB}/scheduling`] ?? 0) + 1);
  });
});
