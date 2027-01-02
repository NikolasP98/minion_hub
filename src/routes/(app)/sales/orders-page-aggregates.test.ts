import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { expect, it, vi } from 'vitest';
import type { CoreCtx } from '$server/auth/core-ctx';
import { load } from './+page.server';

const fixture = vi.hoisted(() => ({ ctx: null as CoreCtx | null, owner: crypto.randomUUID() }));
vi.mock('$server/auth/dataset-ctx', () => ({
  datasetCtx: async (_: unknown, dataset: string) =>
    dataset === 'sales' ? fixture.ctx : { denied: dataset },
  isDenied: (ctx: object) => 'denied' in ctx,
}));
vi.mock('$server/services/rbac.service', async (original) => ({
  ...(await original<typeof import('$server/services/rbac.service')>()),
  ownerFilter: async () => fixture.owner,
}));
vi.mock('$server/db/with-org-core', () => ({
  withOrgCore: async (ctx: CoreCtx, fn: (tx: unknown) => unknown) => fn(ctx.db),
}));

it('includes older open orders in the cards under the same owner and contact scope', async () => {
  const pg = new PGlite();
  const contact = crypto.randomUUID();
  fixture.ctx = { db: drizzle(pg), tenantId: 'fixture-org' } as unknown as CoreCtx;
  try {
    await pg.exec(`
      create table sales_orders (
        id uuid primary key default gen_random_uuid(), org_id text, human_id text,
        source_booking_id uuid, party_id uuid, crm_contact_id uuid, customer_name text,
        owner_id uuid, event_type_id uuid, product_id uuid, description text, quantity numeric,
        unit_price numeric, total numeric, currency text, status text, invoice_provider_ref text,
        metadata jsonb, created_at timestamptz, updated_at timestamptz
      );
    `);
    const event = {
      locals: {},
      url: new URL('https://fixture.test/sales?contact=' + contact),
      depends: () => {},
    } as Parameters<typeof load>[0];
    expect(await load(event)).toMatchObject({
      sales: { orders: [], stats: { open: 0, committed: 0 } },
    });
    await pg.query(
      `insert into sales_orders(org_id,owner_id,crm_contact_id,status,total,currency,created_at)
      select 'fixture-org',$1,$2,'invoiced',100,'PEN',now()+n*interval '1 minute' from generate_series(1,200) n`,
      [fixture.owner, contact],
    );
    await pg.query(
      `insert into sales_orders(org_id,owner_id,crm_contact_id,status,total,currency,created_at)
      values ('fixture-org',$1,$2,'draft',42.25,'PEN',now()),
             ('fixture-org',$1,gen_random_uuid(),'confirmed',50,'PEN',now()),
             ('fixture-org',gen_random_uuid(),$2,'confirmed',60,'PEN',now()),
             ('other-org',$1,$2,'confirmed',70,'PEN',now())`,
      [fixture.owner, contact],
    );
    const data = await load(event);
    expect(data).toMatchObject({ sales: { stats: { open: 1, committed: 42.25 } } });
    expect(data?.sales).toHaveProperty(
      'orders',
      expect.arrayContaining([expect.objectContaining({ status: 'invoiced' })]),
    );
    expect(data?.sales).toHaveProperty('orders.length', 200);
  } finally {
    await pg.close();
  }
}, 20_000);
