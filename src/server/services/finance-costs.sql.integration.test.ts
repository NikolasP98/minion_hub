import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { drizzle } from 'drizzle-orm/postgres-js';
import { sql } from 'drizzle-orm';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { finCosts, finSettings } from '$server/db/pg-finance-schema';
import { withOrgCore } from '$server/db/with-org-core';
import type { CoreCtx } from '$server/auth/core-ctx';
import { testDatabaseUrl } from '$server/test-utils/test-db-url';
import { validateMarkedLoopbackPostgres } from '../../../scripts/qc/loopback-postgres';

const base = validateMarkedLoopbackPostgres(
  testDatabaseUrl(),
  process.env.REQUIRE_QA_NATIVE_POSTGRES,
  'REQUIRE_QA_NATIVE_POSTGRES',
);

// The migration names public, so it runs verbatim in an owned child database.
const database = `qc_fin_costs_${randomUUID().replaceAll('-', '')}`;
const child = new URL(base.href);
child.pathname = `/${database}`;
const options = { max: 1, prepare: false, onnotice: () => {} } as const;
const admin = postgres(base.href, options);
const fixture = postgres(child.href, options);
const db = drizzle(fixture) as unknown as CoreCtx['db'];
const [ours, theirs, person] = [randomUUID(), randomUUID(), randomUUID()];
const ctx = (tenantId: string): CoreCtx => ({ db, tenantId, profileId: person });
const rent = (orgId: string) => ({
  orgId,
  typeId: 'rent',
  amount: '3100.00',
  currency: 'PEN',
  cadence: 'monthly' as const,
  coversFrom: '2026-03-01',
});
let created = false;
let costId = '';

beforeAll(async () => {
  await admin`create database ${admin(database)} template template0`;
  created = true;
  await fixture.unsafe(`
    create table public.fin_settings (
      org_id text primary key, currency text not null default 'PEN',
      tax_rate numeric not null default 0.18, timezone text not null default 'America/Lima',
      fx_base text not null default 'USD', fx_quote text not null default 'PEN',
      fx_mode text not null default 'auto', fx_manual_rate numeric, fx_auto_rate numeric,
      fx_source text, fx_updated_at timestamptz, updated_at timestamptz not null default now()
    );
    insert into public.fin_settings (org_id) values ('${ours}');
    grant usage on schema public to app_ledger, anon, authenticated;
    grant select, insert, update on public.fin_settings to app_ledger;
    alter default privileges in schema public grant all on tables to anon, authenticated;
  `);
  const body = await readFile(
    new URL('../../../supabase/migrations/20261224120000_fin_costs.sql', import.meta.url),
    'utf8',
  );
  await fixture.begin(async (tx) => {
    await tx.unsafe(body);
  });
  const [row] = await withOrgCore(ctx(ours), (tx) =>
    tx.insert(finCosts).values(rent(ours)).returning({ id: finCosts.id }),
  );
  costId = row.id;
});

afterAll(async () => {
  await fixture.end({ timeout: 5 });
  try {
    if (created) await admin`drop database ${admin(database)} with (force)`;
  } finally {
    await admin.end({ timeout: 5 });
  }
});

describe('finance costs on PostgreSQL', () => {
  it('lets no other organization read, change or remove a cost', async () => {
    const seen = (tenant: string) =>
      withOrgCore(ctx(tenant), (tx) => tx.select({ id: finCosts.id }).from(finCosts));
    expect(await seen(ours)).toEqual([{ id: costId }]);
    expect(await seen(theirs)).toEqual([]);
    const changed = await withOrgCore(ctx(theirs), (tx) =>
      tx
        .update(finCosts)
        .set({ amount: '1.00', voidedAt: new Date() })
        .where(sql`id = ${costId}`)
        .returning({ id: finCosts.id }),
    );
    expect(changed).toEqual([]);
    const unscoped = await fixture.begin(async (tx) => {
      await tx`set local role app_ledger`;
      return tx`select * from public.fin_costs`;
    });
    expect(unscoped).toEqual([]);
    const [row] = await fixture`select amount, voided_at from public.fin_costs`;
    expect(row).toEqual({ amount: '3100.00', voided_at: null });
  });

  it('refuses a cost written for another organization', async () => {
    await expect(
      withOrgCore(ctx(theirs), async (tx) => {
        await tx.insert(finCosts).values(rent(ours));
      }),
    ).rejects.toThrow();
    await expect(
      withOrgCore(ctx(ours), async (tx) => {
        await tx.update(finCosts).set({ orgId: theirs });
      }),
    ).rejects.toThrow();
  });

  it('gives the API roles nothing and the app no delete', async () => {
    const [policy] = await fixture`select relrowsecurity and relforcerowsecurity as forced
      from pg_class where oid = 'public.fin_costs'::regclass`;
    expect(policy.forced).toBe(true);
    for (const role of ['anon', 'authenticated']) {
      const [grant] = await fixture`select
        has_table_privilege(${role}, 'public.fin_costs', 'SELECT,INSERT,UPDATE,DELETE') as allowed`;
      expect(grant.allowed).toBe(false);
    }
    const [app] =
      await fixture`select has_table_privilege('app_ledger', 'public.fin_costs', 'DELETE') as allowed`;
    expect(app.allowed).toBe(false);
  });

  it('keeps the code that already runs working after the migration', async () => {
    const read = () => withOrgCore(ctx(ours), (tx) => tx.select().from(finSettings));
    expect(await read()).toMatchObject([{ orgId: ours, timezone: 'America/Lima' }]);
    await withOrgCore(ctx(ours), async (tx) => {
      await tx.update(finSettings).set({ timezone: 'America/Bogota' });
    });
    expect(await read()).toMatchObject([{ timezone: 'America/Bogota' }]);
    const [row] = await fixture`select cost_types from public.fin_settings`;
    expect(row.cost_types).toBeNull();
  });
});
