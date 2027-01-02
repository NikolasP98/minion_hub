import { readFileSync } from 'node:fs';
import type postgres from 'postgres';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import * as schemaTypes from '@minion-stack/db/pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { openDisposablePostgres } from '../../../scripts/qc/disposable-postgres';
import {
  addLedgerEntry,
  cancelPlan,
  createPlan,
  creditBalance,
  creditBalances,
  getPlan,
  listPlans,
  listLedger,
  addLedgerEntryInTx,
  settlePlanIfPaid,
  type PlanInput,
} from './pos-accounts.service';
import type { CoreCtx } from '$server/auth/core-ctx';
import { withOrgCore } from '$server/db/with-org-core';
import { createGrantsForTicketLine } from './pos-packages.service';
import { requireGrantSourceCurrencies } from './pos/grant-money';
import { cancelPlanOperation, lookupOwnPlanOperation, planRequestHash } from './pos/plan-operation';
import { resolveWalletIdentity, resolveWalletIdentityForAdmission } from './pos/wallet-identity';
import {
  changePaymentMethod,
  closeShift,
  getPosSettings,
  getPosSettingsInTx,
  listPaymentsFor,
  listShiftPayments,
  listShifts,
  lockedOpenShiftInTx,
  recordShiftCashCount,
  shiftSummary,
  submitTicket,
  voidTicket,
} from './pos.service';
import { markPaymentsNeverArrived } from './pos/never-arrived';
import { planTenderChange } from './pos/tender-correction';
import { foldPayments } from '../../routes/(app)/pos/history/payments-fold';
import { DATASETS } from '$server/sandbox/datasets';
import { compile } from '$server/sandbox/query-compiler';
import { lockGrantSources, lockPosIdentityShared, lockPosWalletExclusive } from './pos/lock-key';
import { moneyNumber } from './pos/money';
import { validateDueSchedule } from './pos/payment-plan-schedule';

let harness: Awaited<ReturnType<typeof openDisposablePostgres>>;
let owner: ReturnType<typeof harness.createConnection>;
let ctx: CoreCtx;
let createdPublicLockFunction = false;
const fixtureSchema = `qc_job_stock_${crypto.randomUUID().replaceAll('-', '')}`;
const ORG = 'pos-money-native-org';
const OTHER = 'pos-money-native-other';
const ACTOR = '40000000-0000-4000-8000-000000000001';
const OTHER_ACTOR = '40000000-0000-4000-8000-000000000002';
const client = {
  partyId: '10000000-0000-4000-8000-000000000001',
  crmContactId: '10000000-0000-4000-8000-000000000002',
};
const CLIENT_KEY = `party:${client.partyId}`;
const OTHER_PARTY = '10000000-0000-4000-8000-000000000003';
const OTHER_CONTACT = '10000000-0000-4000-8000-000000000004';
const ALT_PARTY = '10000000-0000-4000-8000-000000000005';
const BOOKING = '20000000-0000-4000-8000-000000000001';
const FOREIGN_BOOKING = '20000000-0000-4000-8000-000000000002';
const tables = [
  'pos_payment_plans',
  'pos_client_ledger',
  'sched_bookings',
  'pos_tickets',
  'pos_ticket_lines',
  'pos_payments',
  'pos_package_redemptions',
  'pos_package_grants',
  'pos_settings',
  'crm_contacts',
  'parties',
  'app_modules',
  'naming_series_counters',
  'fin_product_components',
  'fin_products',
];
const input = (patch: Partial<PlanInput> = {}): PlanInput => {
  const value: PlanInput = {
    client,
    title: 'Disposable agreement',
    totalAmount: 100,
    currency: 'PEN',
    ...patch,
  };
  if (value.operationId !== undefined && !Object.hasOwn(patch, 'clientKey')) {
    value.clientKey = CLIENT_KEY;
  }
  return value;
};

beforeAll(async () => {
  // No implicit application URL or optional skip: identity and disposable marker are mandatory.
  harness = await openDisposablePostgres();
  await harness.owner.unsafe(`CREATE SCHEMA "${fixtureSchema}"`);
  owner = harness.createConnection(fixtureSchema);
  const migration = readFileSync(
    new URL('../../../supabase/migrations/20260914000000_pos_packages_plans.sql', import.meta.url),
    'utf8',
  );
  for (const table of ['pos_client_ledger', 'pos_payment_plans']) {
    const start = migration.indexOf(`create table if not exists public.${table} (`);
    const end = migration.indexOf('--> statement-breakpoint', start);
    if (start < 0 || end <= start) throw new Error(`Missing production DDL for ${table}`);
    await owner.unsafe(migration.slice(start, end).replaceAll('public.', `"${fixtureSchema}".`));
  }
  await owner.unsafe(`
    CREATE TABLE sched_bookings (id uuid PRIMARY KEY, org_id text NOT NULL, party_id uuid, crm_contact_id uuid, payment_plan_id uuid, updated_at timestamptz NOT NULL DEFAULT now());
    CREATE TABLE pos_shifts (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), org_id text NOT NULL,
      status text NOT NULL DEFAULT 'open', opened_by uuid, opened_at timestamptz NOT NULL DEFAULT now(),
      opening_float jsonb NOT NULL DEFAULT '{}', closed_by uuid, closed_at timestamptz,
      expected jsonb, counted jsonb, note text, cash_count_due boolean NOT NULL DEFAULT false,
      created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE pos_tickets (
      id uuid PRIMARY KEY, org_id text NOT NULL, human_id text,
      shift_id uuid NOT NULL DEFAULT '00000000-0000-4000-8000-000000000000',
      party_id uuid, crm_contact_id uuid, customer_name text,
      status text NOT NULL, subtotal numeric NOT NULL DEFAULT 0, discount numeric NOT NULL DEFAULT 0,
      total numeric NOT NULL DEFAULT 0, currency text NOT NULL DEFAULT 'PEN', note text,
      stock_entry_id uuid, stock_warning jsonb, invoice_provider_ref text, created_by uuid,
      submitted_at timestamptz NOT NULL DEFAULT now(), voided_at timestamptz, voided_by uuid,
      metadata jsonb NOT NULL DEFAULT '{}'
    );
    CREATE TABLE pos_ticket_lines (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), org_id text NOT NULL,
      ticket_id uuid NOT NULL REFERENCES pos_tickets(id), kind text NOT NULL DEFAULT 'custom',
      fin_product_id uuid, booking_id uuid, description text NOT NULL DEFAULT 'fixture',
      qty numeric NOT NULL DEFAULT 1, unit_price numeric NOT NULL DEFAULT 0,
      discount numeric NOT NULL DEFAULT 0, total numeric NOT NULL, line_no integer NOT NULL DEFAULT 0,
      modifiers jsonb NOT NULL DEFAULT '[]', plan_id uuid, redemption_id uuid
    );
    CREATE TABLE pos_payments (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), org_id text NOT NULL,
      ticket_id uuid NOT NULL REFERENCES pos_tickets(id), shift_id uuid NOT NULL,
      method text NOT NULL, amount numeric NOT NULL, tendered numeric,
      paid_at timestamptz NOT NULL DEFAULT now(), metadata jsonb NOT NULL DEFAULT '{}'
    );
    CREATE TABLE pos_package_redemptions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), org_id text NOT NULL,
      grant_id uuid NOT NULL, booking_id uuid, ticket_id uuid, ticket_line_id uuid,
      redeemed_at timestamptz NOT NULL DEFAULT now(), redeemed_by uuid,
      reversed_at timestamptz, reversed_by uuid, reversal_reason text
    );
    CREATE TABLE pos_settings (
      org_id text PRIMARY KEY,
      methods jsonb NOT NULL DEFAULT '["cash","card","yape","plin","transfer"]',
      currency text NOT NULL DEFAULT 'PEN',
      surcharges jsonb NOT NULL DEFAULT '{}',
      require_customer boolean NOT NULL DEFAULT false,
      allow_price_override boolean NOT NULL DEFAULT true,
      emission jsonb NOT NULL DEFAULT '{"mode":"off","docTypeDefault":"03"}',
      requirements jsonb NOT NULL DEFAULT '{}',
      shift_mode text NOT NULL DEFAULT 'manual' CHECK (shift_mode IN ('manual','auto')),
      service_correction_window_hours integer NOT NULL DEFAULT 24,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE parties (
      id uuid PRIMARY KEY,
      org_id text NOT NULL,
      name text,
      doc_number text,
      phone9 text
    );
    CREATE TABLE crm_contacts (
      id uuid PRIMARY KEY,
      org_id text NOT NULL,
      party_id uuid,
      display_name text,
      deleted_at timestamptz
    );
    -- changePaymentMethod reads emissions and writes one audit row.
    CREATE TABLE pos_emissions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), org_id text NOT NULL,
      ticket_id uuid NOT NULL, status text NOT NULL DEFAULT 'pending'
    );
    CREATE TABLE doc_audit_log (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), org_id text NOT NULL,
      ref_type text NOT NULL, ref_id uuid NOT NULL, actor_id uuid, actor_name text,
      simulation_role_key text, simulation_generation uuid,
      op text NOT NULL DEFAULT 'update', changes jsonb NOT NULL DEFAULT '[]',
      occurred_at timestamptz NOT NULL DEFAULT now()
    );
    -- submitTicket: module switches, the sale number and the package recipe.
    CREATE TABLE app_modules (
      org_id text NOT NULL, module_id text NOT NULL, enabled boolean NOT NULL DEFAULT true,
      updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (org_id, module_id)
    );
    CREATE TABLE naming_series_counters (
      org_id text NOT NULL, prefix text NOT NULL, n bigint NOT NULL DEFAULT 0,
      updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (org_id, prefix)
    );
    CREATE TABLE fin_products (
      id uuid PRIMARY KEY, org_id text NOT NULL, name text NOT NULL,
      metadata jsonb NOT NULL DEFAULT '{}'
    );
    CREATE TABLE fin_product_components (
      org_id text NOT NULL, bundle_product_id uuid NOT NULL, child_product_id uuid NOT NULL,
      qty numeric NOT NULL DEFAULT 1
    );
  `);
  const grantStart = migration.indexOf('create table if not exists public.pos_package_grants (');
  const grantEnd = migration.indexOf('--> statement-breakpoint', grantStart);
  if (grantStart < 0 || grantEnd <= grantStart) throw new Error('Missing production grant DDL');
  await owner.unsafe(
    migration.slice(grantStart, grantEnd).replaceAll('public.', `"${fixtureSchema}".`),
  );
  // Every POS mutator now reads the accountant's period lock first (spec
  // 2026-10-15 T4) — the real DDL, plus the minimal fin_settings the month
  // resolution joins for the org's accounting timezone.
  await owner.unsafe(`
    CREATE TABLE fin_settings (
      org_id text PRIMARY KEY, timezone text NOT NULL DEFAULT 'America/Lima',
      currency text NOT NULL DEFAULT 'PEN', tax_rate numeric NOT NULL DEFAULT 0.18,
      fx_base text NOT NULL DEFAULT 'USD', fx_quote text NOT NULL DEFAULT 'PEN',
      fx_mode text NOT NULL DEFAULT 'auto', fx_manual_rate numeric, fx_auto_rate numeric,
      fx_source text, fx_updated_at timestamptz, updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE stk_entries (
      id uuid PRIMARY KEY, org_id text NOT NULL, human_id text, type text NOT NULL, status text NOT NULL,
      party_id uuid, note text, posted_at timestamptz, physical_at timestamptz, created_by text,
      metadata jsonb, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now()
    );
    CREATE TABLE stk_entry_lines (org_id text, entry_id uuid, item_id uuid, qty numeric, from_warehouse_id uuid);
    CREATE TABLE stk_ledger (org_id text, entry_id uuid, item_id uuid, warehouse_id uuid, qty_delta numeric);
    CREATE TABLE stk_counts (org_id text, id uuid, status text, counted_at timestamptz);
    CREATE TABLE stk_count_lines (org_id text, id uuid, count_id uuid, item_id uuid, warehouse_id uuid);
    CREATE TABLE stk_checkpoint_skips (
      org_id text, entry_id uuid, count_line_id uuid, item_id uuid, warehouse_id uuid,
      qty_delta numeric, phase text, physical_at timestamptz
    );
  `);
  const periodLocksMigration = readFileSync(
    new URL('../../../supabase/migrations/20261015120000_pos_period_locks.sql', import.meta.url),
    'utf8',
  );
  await owner.unsafe(periodLocksMigration.replaceAll('public.', `"${fixtureSchema}".`));
  // Voiding a sale also closes its unfinished stock work.
  for (const file of [
    '20261221120000_stock_work_intents.sql',
    '20261226010000_stock_work_intents_sale_check.sql',
  ]) {
    const url = new URL(`../../../supabase/migrations/${file}`, import.meta.url);
    await owner.unsafe(readFileSync(url, 'utf8').replaceAll('public.', `"${fixtureSchema}".`));
  }
  await owner.unsafe(`
    GRANT USAGE ON SCHEMA "${fixtureSchema}" TO app_ledger;
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA "${fixtureSchema}" TO app_ledger;
  `);
  for (const table of tables)
    await owner.unsafe(`
    ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;
    ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;
    CREATE POLICY fixture_org ON ${table} TO app_ledger USING (org_id = current_setting('app.current_org_id', true)) WITH CHECK (org_id = current_setting('app.current_org_id', true));
  `);
  // Exercise the complete forward migration, including its actual grants and RLS policy.
  const operationsMigration = readFileSync(
    new URL('../../../supabase/migrations/20261003120000_pos_plan_operations.sql', import.meta.url),
    'utf8',
  );
  await owner.unsafe(operationsMigration.replaceAll('public.', `"${fixtureSchema}".`));
  const walletMigration = readFileSync(
    new URL('../../../supabase/migrations/20261003130000_pos_wallet_currency.sql', import.meta.url),
    'utf8',
  );
  const existingLockFunction = await harness.owner`
    SELECT to_regprocedure('public.pos_advisory_key_v1(text,text,text,text)') IS NOT NULL AS present
  `;
  if (!existingLockFunction[0].present) {
    const helperEnd = walletMigration.indexOf(
      'CREATE OR REPLACE FUNCTION public.pos_lock_identity_orgs_v1',
    );
    if (helperEnd < 0) throw new Error('Missing production POS lock helper');
    await harness.owner.unsafe(walletMigration.slice(0, helperEnd));
    createdPublicLockFunction = true;
  }
  await owner.unsafe(walletMigration.replaceAll('public.', `"${fixtureSchema}".`));
  const db = drizzle(harness.createConnection(fixtureSchema), { schema: schemaTypes });
  ctx = { tenantId: ORG, db, profileId: ACTOR };
});

beforeEach(async () => {
  await owner.unsafe(`TRUNCATE ${tables.join(', ')}, pos_plan_operation_cancellations CASCADE`);
  await owner`INSERT INTO sched_bookings (id,org_id,party_id) VALUES (${BOOKING},${ORG},${client.partyId}),(${FOREIGN_BOOKING},${OTHER},${client.partyId})`;
  await owner`INSERT INTO parties (id,org_id,name) VALUES (${client.partyId},${ORG},'Fixture client'),(${ALT_PARTY},${ORG},'Alternate client'),(${OTHER_PARTY},${OTHER},'Other client')`;
  await owner`INSERT INTO crm_contacts (id,org_id,party_id,display_name) VALUES (${client.crmContactId},${ORG},${client.partyId},'Fixture contact'),(${OTHER_CONTACT},${OTHER},${OTHER_PARTY},'Other contact')`;
});

afterAll(async () => {
  if (!harness) return;
  try {
    await harness.owner.unsafe(`DROP SCHEMA IF EXISTS "${fixtureSchema}" CASCADE`);
    if (createdPublicLockFunction) {
      await harness.owner.unsafe(
        'DROP FUNCTION IF EXISTS public.pos_advisory_key_v1(text,text,text,text)',
      );
    }
    const rows =
      await harness.owner`SELECT nspname FROM pg_namespace WHERE nspname=${fixtureSchema}`;
    expect(rows).toHaveLength(0);
  } finally {
    await harness.close();
  }
});

async function planCount() {
  return Number((await owner`SELECT count(*) AS n FROM pos_payment_plans`)[0].n);
}
async function paid(planId: string, amount: string) {
  const ticketId = crypto.randomUUID();
  await owner`INSERT INTO pos_tickets (id,org_id,status) VALUES (${ticketId},${ORG},'submitted')`;
  await owner`INSERT INTO pos_ticket_lines (org_id,ticket_id,plan_id,total) VALUES (${ORG},${ticketId},${planId},${amount})`;
  return ticketId;
}

describe('native POS decimal and schedule boundaries', () => {
  it('fences package grant currency by the historical source ticket and organization before writing', async () => {
    const ticketId = crypto.randomUUID();
    const lineId = crypto.randomUUID();
    const foreignId = crypto.randomUUID();
    await owner`INSERT INTO pos_tickets (id,org_id,status,currency) VALUES (${ticketId},${ORG},'submitted','JPY'),(${foreignId},${OTHER},'submitted','PEN')`;
    await owner`INSERT INTO pos_ticket_lines (id,org_id,ticket_id,total) VALUES (${lineId},${ORG},${ticketId},100)`;
    const mint = (sourceId = ticketId) =>
      withOrgCore(ctx, (tx) =>
        createGrantsForTicketLine(tx, ORG, {
          client,
          line: {
            ticketId: sourceId,
            lineId,
            packageProductId: '30000000-0000-4000-8000-000000000001',
            qty: 1,
            total: 100,
          },
          edges: [{ childProductId: '30000000-0000-4000-8000-000000000002', qty: 2 }],
        }),
      );
    await expect(mint()).rejects.toMatchObject({ code: 'unsupported_pos_currency' });
    await expect(mint(foreignId)).rejects.toMatchObject({ code: 'invalid_stored_amount' });
    expect((await owner`SELECT count(*) AS n FROM pos_package_grants`)[0].n).toBe('0');
    await owner`UPDATE pos_tickets SET currency='PEN' WHERE id=${ticketId}`;
    expect(await mint()).toMatchObject([{ unitValue: '50.00', sessionsTotal: 2 }]);
    await expect(
      owner`UPDATE pos_tickets SET currency='KWD' WHERE id=${ticketId}`,
    ).rejects.toMatchObject({ code: '23503' });
    expect(
      await withOrgCore(ctx, (tx) => requireGrantSourceCurrencies(tx, ORG, [ticketId])),
    ).toEqual(new Map([[ticketId, 'PEN']]));
    expect(await owner`SELECT unit_value::text AS value FROM pos_package_grants`).toEqual([
      { value: '50.00' },
    ]);
  });

  it('persists rounded principal and reconciled dates through the real service and RLS transaction', async () => {
    const plan = await createPlan(
      ctx,
      input({
        totalAmount: 1.005,
        dueSchedule: [
          { dueOn: '2026-11-03', amount: 0.51 },
          { dueOn: '2026-10-03', amount: 0.5 },
        ],
      }),
    );
    expect(plan.totalAmount).toBe('1.01');
    expect(plan.dueSchedule).toEqual([
      { dueOn: '2026-10-03', amount: 0.5 },
      { dueOn: '2026-11-03', amount: 0.51 },
    ]);
    const rows =
      await owner`SELECT total_amount::text AS principal, currency FROM pos_payment_plans WHERE id=${plan.id}`;
    expect(rows).toEqual([{ principal: '1.01', currency: 'PEN' }]);
  });

  it('rejects bad dates, subcent rows, oversized and mismatched schedules without inserting a plan', async () => {
    for (const dueSchedule of [
      [{ dueOn: '2026-02-29', amount: 100 }],
      [{ dueOn: '2026-10-03', amount: 99.999 }],
      [{ dueOn: '2026-10-03', amount: 99.99 }],
      [{ dueOn: '2026-10-03', amount: 100.01 }],
      Array(366).fill({ dueOn: '2026-10-03', amount: 1 }),
    ]) {
      await expect(createPlan(ctx, input({ dueSchedule }))).rejects.toMatchObject({
        code: 'invalid_due_schedule',
      });
      expect(await planCount()).toBe(0);
    }
  });

  it('rejects principal overflow and unsupported currencies before mutation and preserves absent schedules', async () => {
    await expect(createPlan(ctx, input({ totalAmount: 9999999999.995 }))).rejects.toMatchObject({
      code: 'invalid_amount',
    });
    await expect(createPlan(ctx, input({ currency: 'JPY' }))).rejects.toMatchObject({
      code: 'unsupported_pos_currency',
    });
    expect(await planCount()).toBe(0);
    const plan = await createPlan(ctx, input({ dueSchedule: [] }));
    expect(plan.dueSchedule).toBeNull();
    expect((await getPlan(ctx, plan.id))?.scheduleIssue).toBeNull();
    await owner`UPDATE pos_payment_plans SET currency='JPY' WHERE id=${plan.id}`;
    await expect(cancelPlan(ctx, plan.id)).rejects.toMatchObject({
      code: 'unsupported_pos_currency',
    });
    expect((await owner`SELECT status FROM pos_payment_plans WHERE id=${plan.id}`)[0].status).toBe(
      'open',
    );
  });

  it('commits both booking links and rolls back missing, foreign or already funded booking attempts', async () => {
    for (const bookingId of [crypto.randomUUID(), FOREIGN_BOOKING]) {
      await expect(createPlan(ctx, input({ bookingId }))).rejects.toMatchObject({
        code: 'not_found',
      });
      expect(await planCount()).toBe(0);
    }
    const plan = await createPlan(ctx, input({ bookingId: BOOKING }));
    expect(plan.bookingId).toBe(BOOKING);
    expect(
      (await owner`SELECT payment_plan_id FROM sched_bookings WHERE id=${BOOKING}`)[0]
        .payment_plan_id,
    ).toBe(plan.id);
    await expect(createPlan(ctx, input({ bookingId: BOOKING }))).rejects.toMatchObject({
      code: 'booking_already_planned',
    });
    expect(await planCount()).toBe(1);
    expect(
      (await owner`SELECT payment_plan_id FROM sched_bookings WHERE id=${FOREIGN_BOOKING}`)[0]
        .payment_plan_id,
    ).toBeNull();
  });

  it('reads only the unpaid instalment remainder and never offers settled or overpaid principal', async () => {
    const plan = await createPlan(
      ctx,
      input({
        dueSchedule: [
          { dueOn: '2026-10-03', amount: 60 },
          { dueOn: '2026-11-03', amount: 40 },
        ],
      }),
    );
    await paid(plan.id, '40.00');
    expect(await getPlan(ctx, plan.id)).toMatchObject({
      remaining: 60,
      paidToDate: 40,
      nextDue: { amount: 20 },
      scheduleIssue: null,
    });
    await paid(plan.id, '20.00');
    expect(await getPlan(ctx, plan.id)).toMatchObject({ remaining: 40, nextDue: { amount: 40 } });
    await paid(plan.id, '40.00');
    expect(await getPlan(ctx, plan.id)).toMatchObject({
      remaining: 0,
      isPaid: true,
      nextDue: null,
    });
    await paid(plan.id, '10.00');
    expect(await getPlan(ctx, plan.id)).toMatchObject({
      remaining: -10,
      isPaid: true,
      nextDue: null,
    });
    await owner`UPDATE pos_tickets SET currency='JPY' WHERE org_id=${ORG}`;
    await expect(getPlan(ctx, plan.id)).rejects.toMatchObject({
      code: 'unsupported_pos_currency',
    });
  });

  it('keeps legacy schedule corruption visible without hiding valid balance or changing history', async () => {
    const plan = await createPlan(ctx, input());
    await paid(plan.id, '40.00');
    for (const [schedule, issue] of [
      [[{ dueOn: 'soon', amount: 100 }], 'invalid_rows'],
      [[{ dueOn: '2026-10-03', amount: 90 }], 'principal_mismatch'],
    ] as const) {
      await owner`UPDATE pos_payment_plans SET due_schedule=${JSON.stringify(schedule)}::text::jsonb WHERE id=${plan.id}`;
      expect(await getPlan(ctx, plan.id)).toMatchObject({
        remaining: 60,
        paidToDate: 40,
        nextDue: null,
        scheduleIssue: issue,
      });
      expect(
        (await owner`SELECT due_schedule FROM pos_payment_plans WHERE id=${plan.id}`)[0]
          .due_schedule,
      ).toEqual(schedule);
    }
  });

  it('conserves signed ledger cents and rejects unsafe new or corrupt stored amounts', async () => {
    for (const amount of [1.005, -1.005])
      await addLedgerEntry(ctx, { client, kind: 'adjustment', amount, currency: 'PEN' });
    expect(await creditBalance(ctx, client)).toBe(0);
    expect((await listLedger(ctx, client)).map((row) => row.amount).sort()).toEqual([
      '-1.01',
      '1.01',
    ]);
    await expect(
      addLedgerEntry(ctx, { client, kind: 'topup', amount: 9999999999.995, currency: 'PEN' }),
    ).rejects.toMatchObject({ code: 'invalid_amount' });
    await expect(
      addLedgerEntry(ctx, { client, kind: 'topup', amount: 1, currency: 'KWD' }),
    ).rejects.toMatchObject({ code: 'unsupported_pos_currency' });
    expect((await owner`SELECT count(*)::int AS n FROM pos_client_ledger`)[0].n).toBe(2);
    await owner`INSERT INTO pos_client_ledger (org_id,party_id,kind,amount,currency) VALUES (${ORG},${client.partyId},'adjustment','NaN','PEN')`;
    await expect(creditBalance(ctx, client)).rejects.toMatchObject({
      code: 'invalid_stored_amount',
    });
  });
});

function independentCtx(tenantId = ORG, profileId = ACTOR): CoreCtx {
  return {
    tenantId,
    profileId,
    db: drizzle(harness.createConnection(fixtureSchema), { schema: schemaTypes }),
  };
}

async function waitForAdvisoryWaiters(count: number) {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const rows =
      await harness.owner`SELECT count(*) AS n FROM pg_locks WHERE locktype='advisory' AND NOT granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database())`;
    if (Number(rows[0].n) >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Expected ${count} actual PostgreSQL advisory-lock waiters`);
}

/** Row-lock sibling of `waitForAdvisoryWaiters`: the first waiter on a locked
 *  row waits on the holder's transactionid, later ones on the tuple. Pass a
 *  function to end the wait early for a racer that (wrongly) never queues, or
 *  a list of lock types to wait on something other than a row. */
async function waitForRowLockWaiters(
  count: number,
  opt: (() => boolean) | string[] = ['tuple', 'transactionid'],
) {
  const orDone = typeof opt === 'function' ? opt : () => false;
  const locktypes = typeof opt === 'function' ? ['tuple', 'transactionid'] : opt;
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (orDone()) return;
    const rows =
      await harness.owner`SELECT count(*) AS n FROM pg_locks WHERE locktype = ANY(${locktypes}) AND NOT granted AND (database IS NULL OR database=(SELECT oid FROM pg_database WHERE datname=current_database()))`;
    if (Number(rows[0].n) >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Expected ${count} actual PostgreSQL ${locktypes.join('/')} lock waiters`);
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function seedContactOnlyTicket(amount = '-30.00') {
  const shiftId = crypto.randomUUID();
  const ticketId = crypto.randomUUID();
  await owner`INSERT INTO pos_shifts (id,org_id,status,opened_by) VALUES (${shiftId},${ORG},'open',${ACTOR})`;
  await owner`INSERT INTO pos_tickets (
    id,org_id,human_id,shift_id,crm_contact_id,status,subtotal,total,currency,created_by
  ) VALUES (
    ${ticketId},${ORG},${`T-${ticketId.slice(0, 8)}`},${shiftId},${client.crmContactId},
    'submitted',30,30,'PEN',${ACTOR}
  )`;
  await owner`INSERT INTO pos_client_ledger (
    org_id,crm_contact_id,kind,amount,currency,ticket_id,created_by
  ) VALUES (${ORG},${client.crmContactId},'redemption',${amount},'PEN',${ticketId},${ACTOR})`;
  return { shiftId, ticketId };
}

/** A 30.00 PEN cash sale to the fixture client, paid on the actor's open shift. */
async function seedCashTicket() {
  const shiftId = crypto.randomUUID();
  const ticketId = crypto.randomUUID();
  await owner`INSERT INTO pos_shifts (id,org_id,status,opened_by) VALUES (${shiftId},${ORG},'open',${ACTOR})`;
  await owner`INSERT INTO pos_tickets (
    id,org_id,human_id,shift_id,party_id,crm_contact_id,status,subtotal,total,currency,created_by
  ) VALUES (
    ${ticketId},${ORG},${`T-${ticketId.slice(0, 8)}`},${shiftId},${client.partyId},
    ${client.crmContactId},'submitted',30,30,'PEN',${ACTOR}
  )`;
  await owner`INSERT INTO pos_payments (org_id,ticket_id,shift_id,method,amount)
    VALUES (${ORG},${ticketId},${shiftId},'cash','30.00')`;
  return { shiftId, ticketId };
}

/** One void queued behind a held ticket row, the other behind the stock gate the first one holds. */
async function raceTwoVoids(ticketId: string, refund: 'cash' | 'credit') {
  const holderReady = deferred();
  const releaseHolder = deferred();
  const holder = owner.begin(async (tx) => {
    await tx`SELECT id FROM pos_tickets WHERE id=${ticketId} FOR UPDATE`;
    holderReady.resolve();
    await releaseHolder.promise;
  });
  await holderReady.promise;
  const voids = [0, 1].map(() =>
    voidTicket(independentCtx(), ticketId, { id: ACTOR, name: 'Fixture actor' }, { refund }),
  );
  try {
    await waitForRowLockWaiters(2, ['tuple', 'transactionid', 'advisory']);
    releaseHolder.resolve();
    await holder;
    return await Promise.allSettled(voids);
  } finally {
    releaseHolder.resolve();
    await Promise.allSettled([holder, ...voids]);
  }
}

function expectOneVoidWins(results: PromiseSettledResult<unknown>[]) {
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  const rejected = results.filter((r) => r.status === 'rejected');
  expect(rejected).toHaveLength(1);
  expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({ code: 'already_void' });
}

describe('native void concurrency', () => {
  it('refunds a cash ticket once when two voids race on the ticket row', async () => {
    const { ticketId } = await seedCashTicket();
    expectOneVoidWins(await raceTwoVoids(ticketId, 'cash'));
    expect(
      await owner`SELECT method, amount::text AS amount FROM pos_payments
        WHERE ticket_id=${ticketId} AND metadata->>'voidOf'=${ticketId}`,
    ).toEqual([{ method: 'cash', amount: '-30.00' }]);
    expect(await owner`SELECT status FROM pos_tickets WHERE id=${ticketId}`).toEqual([
      { status: 'void' },
    ]);
  });

  it('moves the client balance once when two credit-refund voids race on the ticket row', async () => {
    const { ticketId } = await seedCashTicket();
    expectOneVoidWins(await raceTwoVoids(ticketId, 'credit'));
    expect(
      await owner`SELECT kind, amount::text AS amount FROM pos_client_ledger
        WHERE ticket_id=${ticketId} AND metadata->>'voidOf'=${ticketId}`,
    ).toEqual([{ kind: 'refund', amount: '30.00' }]);
    expect(
      await owner`SELECT count(*)::int AS n FROM pos_payments WHERE ticket_id=${ticketId}`,
    ).toEqual([{ n: 1 }]);
  });
});

/** Holds the plan row FOR UPDATE until released, so racers queue behind it. */
async function holdPlanRow(planId: string) {
  const ready = deferred();
  const release = deferred();
  const holder = owner.begin(async (tx) => {
    await tx`SELECT id FROM pos_payment_plans WHERE id=${planId} FOR UPDATE`;
    ready.resolve();
    await release.promise;
  });
  await ready.promise;
  return { holder, release: release.resolve };
}

const fixtureActor = { id: ACTOR, name: 'Fixture actor' };

describe('native plan state after a void', () => {
  it('reopens a settled plan when its settling instalment is voided, then cancel works', async () => {
    const plan = await createPlan(ctx, input());
    const first = await paid(plan.id, '40.00');
    const settling = await paid(plan.id, '60.00');
    expect((await settlePlanIfPaid(ctx, plan.id)).plan.status).toBe('settled');

    await voidTicket(ctx, settling, fixtureActor, { refund: 'none' });
    expect(
      await owner`SELECT status, settled_at FROM pos_payment_plans WHERE id=${plan.id}`,
    ).toEqual([{ status: 'open', settled_at: null }]);
    expect(await getPlan(ctx, plan.id)).toMatchObject({ isPaid: false, remaining: 60 });

    // Open again ⇒ it can be cancelled (it threw plan_settled before) …
    expect(await cancelPlan(ctx, plan.id)).toMatchObject({ status: 'cancelled' });
    // … and voiding another instalment of a cancelled plan leaves it cancelled.
    await voidTicket(ctx, first, fixtureActor, { refund: 'none' });
    expect((await getPlan(ctx, plan.id))?.plan.status).toBe('cancelled');
  });

  it('reopened plans accept a new instalment that settles them again', async () => {
    const plan = await createPlan(ctx, input());
    const settling = await paid(plan.id, '100.00');
    const firstSettledAt = (await settlePlanIfPaid(ctx, plan.id)).plan.settledAt;
    await voidTicket(ctx, settling, fixtureActor, { refund: 'none' });
    await paid(plan.id, '100.00');
    // A fresh settledAt proves the plan went open → settled again, not that it stayed settled.
    const resettled = (await settlePlanIfPaid(ctx, plan.id)).plan;
    expect(resettled.status).toBe('settled');
    expect(resettled.settledAt?.getTime()).toBeGreaterThan(firstSettledAt!.getTime());
  });

  it('a void racing settlePlanIfPaid never leaves the plan settled and unpaid', async () => {
    const plan = await createPlan(ctx, input());
    const first = await paid(plan.id, '40.00');
    await paid(plan.id, '60.00'); // fully paid; the post-sale settle has not run yet
    const { holder, release } = await holdPlanRow(plan.id);
    const settling = settlePlanIfPaid(independentCtx(), plan.id);
    let voidDone = false;
    const voiding = voidTicket(independentCtx(), first, fixtureActor, { refund: 'none' });
    voiding.then(
      () => (voidDone = true),
      () => (voidDone = true),
    );
    try {
      await waitForRowLockWaiters(1);
      // Settle queued first; the void either queues behind it on the plan row
      // or (without the plan lock) finishes before settle can re-check.
      await waitForRowLockWaiters(2, () => voidDone);
      release();
      await holder;
      await settling;
      await voiding;
      const detail = await getPlan(ctx, plan.id);
      expect(detail).toMatchObject({ isPaid: false, plan: { status: 'open' } });
    } finally {
      release();
      await Promise.allSettled([holder, settling, voiding]);
    }
  });

  it('a cancel racing settlePlanIfPaid leaves one consistent outcome', async () => {
    const plan = await createPlan(ctx, input());
    await paid(plan.id, '100.00');
    const { holder, release } = await holdPlanRow(plan.id);
    const settling = settlePlanIfPaid(independentCtx(), plan.id);
    let cancelling: Promise<unknown> = Promise.resolve();
    try {
      await waitForRowLockWaiters(1);
      cancelling = cancelPlan(independentCtx(), plan.id);
      await waitForRowLockWaiters(2);
      release();
      await holder;
      await settling;
      await expect(cancelling).rejects.toMatchObject({ code: 'plan_settled' });
      expect(
        await owner`SELECT status, cancelled_at IS NULL AS never_cancelled FROM pos_payment_plans WHERE id=${plan.id}`,
      ).toEqual([{ status: 'settled', never_cancelled: true }]);
    } finally {
      release();
      await Promise.allSettled([holder, settling, cancelling]);
    }
  });
});

describe('native wallet migration authority', () => {
  it('keeps the application ledger append-only under forced RLS and exposes only the versioned lock helper', async () => {
    const [role] = await owner<
      {
        owner: string;
        app_owner: boolean;
        inherit: boolean;
        superuser: boolean;
        bypassrls: boolean;
        select_insert: boolean;
        update_delete: boolean;
        execute_lock: boolean;
      }[]
    >`
      SELECT pg_get_userbyid(c.relowner) AS owner,
        pg_get_userbyid(c.relowner) = 'app_ledger' AS app_owner,
        r.rolinherit AS inherit, r.rolsuper AS superuser, r.rolbypassrls AS bypassrls,
        has_table_privilege('app_ledger', ${`${fixtureSchema}.pos_client_ledger`}, 'SELECT,INSERT') AS select_insert,
        has_table_privilege('app_ledger', ${`${fixtureSchema}.pos_client_ledger`}, 'UPDATE,DELETE') AS update_delete,
        has_function_privilege('app_ledger', 'public.pos_advisory_key_v1(text,text,text,text)', 'EXECUTE') AS execute_lock
      FROM pg_class c
      JOIN pg_namespace n ON n.oid=c.relnamespace
      CROSS JOIN pg_roles r
      WHERE n.nspname=${fixtureSchema} AND c.relname='pos_client_ledger' AND r.rolname='app_ledger'
    `;
    expect(role).toMatchObject({
      owner: 'minion_qc',
      app_owner: false,
      inherit: false,
      superuser: false,
      bypassrls: false,
      select_insert: true,
      update_delete: false,
      execute_lock: true,
    });
    expect(
      await owner`SELECT public.pos_advisory_key_v1('wallet',${ORG},${CLIENT_KEY},'PEN') AS key`,
    ).toHaveLength(1);
    await expect(
      owner`SELECT public.pos_advisory_key_v1('unknown',${ORG},'','')`,
    ).rejects.toMatchObject({ code: '22023' });
    await expect(
      owner`SELECT public.pos_advisory_key_v1('settings','','','')`,
    ).rejects.toMatchObject({ code: '22023' });

    const inserted = await owner.begin(async (tx) => {
      await tx`SELECT set_config('role','app_ledger',true),set_config('app.current_org_id',${ORG},true)`;
      await tx`INSERT INTO pos_client_ledger (org_id,party_id,kind,amount,currency) VALUES (${ORG},${client.partyId},'topup',10,'PEN')`;
      return tx`SELECT amount::text AS amount FROM pos_client_ledger`;
    });
    expect(inserted).toEqual([{ amount: '10.00' }]);
    for (const statement of [
      'UPDATE pos_client_ledger SET amount=11',
      'DELETE FROM pos_client_ledger',
    ]) {
      await expect(
        owner.begin(async (tx) => {
          await tx`SELECT set_config('role','app_ledger',true),set_config('app.current_org_id',${ORG},true)`;
          return tx.unsafe(statement);
        }),
      ).rejects.toMatchObject({ code: '42501' });
    }
    const foreign = await owner.begin(async (tx) => {
      await tx`SELECT set_config('role','app_ledger',true),set_config('app.current_org_id',${OTHER},true)`;
      return tx`SELECT * FROM pos_client_ledger`;
    });
    expect(foreign).toHaveLength(0);
    await expect(
      owner.begin(async (tx) => {
        await tx`SELECT set_config('role','app_ledger',true),set_config('app.current_org_id',${OTHER},true)`;
        return tx`INSERT INTO pos_client_ledger (org_id,party_id,kind,amount,currency) VALUES (${ORG},${client.partyId},'topup',10,'PEN')`;
      }),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('isolates signed balances by currency and canonical party across contact aliases', async () => {
    await addLedgerEntry(ctx, { client, kind: 'topup', amount: 100, currency: 'PEN' });
    await addLedgerEntry(ctx, {
      client: { crmContactId: client.crmContactId },
      kind: 'topup',
      amount: 100,
      currency: 'USD',
    });
    await addLedgerEntry(ctx, {
      client: { partyId: client.partyId },
      kind: 'redemption',
      amount: -100,
      currency: 'PEN',
    });
    expect(await creditBalances(ctx, { crmContactId: client.crmContactId })).toEqual([
      { currency: 'PEN', balance: 0 },
      { currency: 'USD', balance: 100 },
    ]);
    expect(await creditBalance(ctx, client)).toBe(0);
    expect(
      await owner`SELECT currency, sum(amount)::text AS balance FROM pos_client_ledger GROUP BY currency ORDER BY currency`,
    ).toEqual([
      { currency: 'PEN', balance: '0.00' },
      { currency: 'USD', balance: '100.00' },
    ]);
  });

  it('serializes application and raw identity changes in both winner orders', async () => {
    const readerReady = deferred();
    const releaseReader = deferred();
    const oldIdentity = withOrgCore(independentCtx(), async (tx) => {
      await lockPosIdentityShared(tx, ORG);
      const identity = await resolveWalletIdentity(
        tx,
        ORG,
        { crmContactId: client.crmContactId },
        { lock: false },
      );
      readerReady.resolve();
      await releaseReader.promise;
      return identity;
    });
    await readerReady.promise;
    const appWriter = owner.begin(async (tx) => {
      await tx`SELECT set_config('role','app_ledger',true),set_config('app.current_org_id',${ORG},true)`;
      return tx`UPDATE crm_contacts SET party_id=${ALT_PARTY} WHERE id=${client.crmContactId}`;
    });
    await waitForAdvisoryWaiters(1);
    releaseReader.resolve();
    expect(await oldIdentity).toMatchObject({ clientKey: CLIENT_KEY });
    await appWriter;

    const writerReady = deferred();
    const releaseWriter = deferred();
    const ownerWriter = owner.begin(async (tx) => {
      await tx`UPDATE crm_contacts SET party_id=${client.partyId} WHERE id=${client.crmContactId}`;
      writerReady.resolve();
      await releaseWriter.promise;
    });
    await writerReady.promise;
    const currentIdentity = resolveWalletIdentityForAdmission(independentCtx(), {
      crmContactId: client.crmContactId,
    });
    await waitForAdvisoryWaiters(1);
    releaseWriter.resolve();
    await ownerWriter;
    expect(await currentIdentity).toMatchObject({ clientKey: CLIENT_KEY });
  });

  it('serializes a contact-only ticket void with a concurrent spend on the bridged party wallet', async () => {
    const { ticketId } = await seedContactOnlyTicket();
    const spendReady = deferred();
    const releaseSpend = deferred();
    const spend = withOrgCore(independentCtx(), async (tx) => {
      await lockPosIdentityShared(tx, ORG);
      const identity = await resolveWalletIdentity(tx, ORG, client, { lock: false });
      await lockPosWalletExclusive(tx, ORG, identity.clientKey, 'PEN');
      await addLedgerEntryInTx(
        tx,
        ORG,
        { client, kind: 'redemption', amount: -10, currency: 'PEN' },
        { identity, walletAlreadyLocked: true },
      );
      spendReady.resolve();
      await releaseSpend.promise;
    });
    await spendReady.promise;
    const voiding = voidTicket(independentCtx(), ticketId, { id: ACTOR, name: 'Fixture actor' });
    try {
      await waitForAdvisoryWaiters(1);
      releaseSpend.resolve();
      await spend;
      await expect(voiding).resolves.toMatchObject({ id: ticketId, status: 'void' });

      const rows = await owner<
        {
          party_id: string | null;
          crm_contact_id: string | null;
          amount: string;
          void_of: string | null;
        }[]
      >`SELECT party_id,crm_contact_id,amount::text AS amount,metadata->>'voidOf' AS void_of
        FROM pos_client_ledger ORDER BY created_at,id`;
      expect(rows).toHaveLength(3);
      expect(rows.filter((row) => row.party_id === null)).toHaveLength(2);
      expect(rows.filter((row) => row.party_id === client.partyId)).toHaveLength(1);
      expect(rows.find((row) => row.void_of)).toMatchObject({
        party_id: null,
        crm_contact_id: client.crmContactId,
        amount: '30.00',
      });
      expect(
        (await owner`SELECT sum(amount)::text AS balance FROM pos_client_ledger`)[0].balance,
      ).toBe('-10.00');
    } finally {
      releaseSpend.resolve();
      await Promise.allSettled([spend, voiding]);
    }
  });

  it('waits for a bridge winner then locks the contact-only refund under the newly active party', async () => {
    const { ticketId } = await seedContactOnlyTicket();
    const bridgeReady = deferred();
    const releaseBridge = deferred();
    const bridge = owner.begin(async (tx) => {
      await tx`UPDATE crm_contacts SET party_id=${ALT_PARTY} WHERE id=${client.crmContactId}`;
      bridgeReady.resolve();
      await releaseBridge.promise;
    });
    await bridgeReady.promise;

    const walletReady = deferred();
    const releaseWallet = deferred();
    const newOwnerWallet = withOrgCore(independentCtx(), async (tx) => {
      await lockPosWalletExclusive(tx, ORG, `party:${ALT_PARTY}`, 'PEN');
      walletReady.resolve();
      await releaseWallet.promise;
    });
    await walletReady.promise;

    const voiding = voidTicket(independentCtx(), ticketId, { id: ACTOR, name: 'Fixture actor' });
    try {
      await waitForAdvisoryWaiters(1);
      releaseBridge.resolve();
      await bridge;
      await waitForAdvisoryWaiters(1);
      releaseWallet.resolve();
      await newOwnerWallet;
      await expect(voiding).resolves.toMatchObject({ id: ticketId, status: 'void' });
      expect(
        await owner`SELECT party_id FROM crm_contacts WHERE id=${client.crmContactId}`,
      ).toEqual([{ party_id: ALT_PARTY }]);
      expect(
        await owner`SELECT party_id,crm_contact_id,amount::text AS amount
          FROM pos_client_ledger WHERE metadata ? 'voidOf'`,
      ).toEqual([{ party_id: null, crm_contact_id: client.crmContactId, amount: '30.00' }]);
    } finally {
      releaseBridge.resolve();
      releaseWallet.resolve();
      await Promise.allSettled([bridge, newOwnerWallet, voiding]);
    }
  });

  it('serializes settings writes and makes post-wait readers observe the committed policy revision', async () => {
    const readerReady = deferred();
    const releaseReader = deferred();
    const original = withOrgCore(independentCtx(), async (tx) => {
      const settings = await getPosSettingsInTx(tx, ORG);
      readerReady.resolve();
      await releaseReader.promise;
      return settings;
    });
    await readerReady.promise;
    const appInsert = owner.begin(async (tx) => {
      await tx`SELECT set_config('role','app_ledger',true),set_config('app.current_org_id',${ORG},true)`;
      return tx`INSERT INTO pos_settings (org_id,currency) VALUES (${ORG},'USD')`;
    });
    await waitForAdvisoryWaiters(1);
    releaseReader.resolve();
    const originalSettings = await original;
    await appInsert;
    expect(originalSettings.currency).toBe('PEN');
    const insertedSettings = await withOrgCore(independentCtx(), (tx) =>
      getPosSettingsInTx(tx, ORG),
    );
    expect(insertedSettings.currency).toBe('USD');
    expect(insertedSettings.paymentPolicyRevision).not.toBe(originalSettings.paymentPolicyRevision);

    const writerReady = deferred();
    const releaseWriter = deferred();
    const ownerUpdate = owner.begin(async (tx) => {
      await tx`UPDATE pos_settings SET currency='PEN' WHERE org_id=${ORG}`;
      writerReady.resolve();
      await releaseWriter.promise;
    });
    await writerReady.promise;
    const postWait = withOrgCore(independentCtx(), (tx) => getPosSettingsInTx(tx, ORG));
    await waitForAdvisoryWaiters(1);
    releaseWriter.resolve();
    await ownerUpdate;
    const current = await postWait;
    expect(current.currency).toBe('PEN');
    expect(current.paymentPolicyRevision).not.toBe(insertedSettings.paymentPolicyRevision);
  });

  it('fences grant and source-ticket mutations in both winner orders with fresh trigger validation', async () => {
    const ticketId = crypto.randomUUID();
    const lineId = crypto.randomUUID();
    await owner`INSERT INTO pos_tickets (id,org_id,status,currency) VALUES (${ticketId},${ORG},'submitted','PEN')`;
    await owner`INSERT INTO pos_ticket_lines (id,org_id,ticket_id,total) VALUES (${lineId},${ORG},${ticketId},100)`;
    const grantInput = {
      client,
      line: {
        ticketId,
        lineId,
        packageProductId: '30000000-0000-4000-8000-000000000001',
        qty: 1,
        total: 100,
      },
      edges: [{ childProductId: '30000000-0000-4000-8000-000000000002', qty: 2 }],
    };

    const grantReady = deferred();
    const releaseGrant = deferred();
    const grantWinner = withOrgCore(independentCtx(), async (tx) => {
      await lockGrantSources(tx, ORG, [ticketId]);
      const rows = await createGrantsForTicketLine(tx, ORG, grantInput);
      grantReady.resolve();
      await releaseGrant.promise;
      return rows;
    });
    await grantReady.promise;
    await expect(
      owner`UPDATE pos_tickets SET currency='USD' WHERE id=${ticketId}`,
    ).rejects.toMatchObject({ code: '40001' });
    releaseGrant.resolve();
    expect(await grantWinner).toHaveLength(1);
    await owner`DELETE FROM pos_package_grants`;

    const sourceReady = deferred();
    const releaseSource = deferred();
    const sourceWinner = owner.begin(async (tx) => {
      await tx`UPDATE pos_tickets SET currency='KWD' WHERE id=${ticketId}`;
      sourceReady.resolve();
      await releaseSource.promise;
    });
    await sourceReady.promise;
    const losingGrant = withOrgCore(independentCtx(), (tx) =>
      createGrantsForTicketLine(tx, ORG, grantInput),
    );
    await waitForAdvisoryWaiters(1);
    releaseSource.resolve();
    await sourceWinner;
    await expect(losingGrant).rejects.toMatchObject({ code: 'unsupported_pos_currency' });

    await owner`UPDATE pos_tickets SET currency='PEN' WHERE id=${ticketId}`;
    const pauseKey = BigInt(`0x${crypto.randomUUID().replaceAll('-', '').slice(0, 15)}`).toString();
    await owner.unsafe(`
      CREATE FUNCTION pos_test_pause_ticket_update() RETURNS trigger
      LANGUAGE plpgsql SET search_path=pg_catalog AS $$
      BEGIN
        PERFORM pg_catalog.pg_advisory_xact_lock(${pauseKey}::bigint);
        RETURN NULL;
      END;
      $$;
      CREATE TRIGGER pos_test_pause_ticket_update
      BEFORE UPDATE ON pos_tickets FOR EACH STATEMENT
      EXECUTE FUNCTION pos_test_pause_ticket_update();
    `);
    const commitGrant = deferred();
    const competingOwner = harness.createConnection(fixtureSchema);
    const stagedGrant = owner.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(${pauseKey}::bigint)`;
      await tx`INSERT INTO pos_package_grants (
        org_id,party_id,crm_contact_id,source_ticket_id,source_line_id,
        package_product_id,service_product_id,sessions_total,unit_value
      ) VALUES (
        ${ORG},${client.partyId},${client.crmContactId},${ticketId},${lineId},
        ${grantInput.line.packageProductId},${grantInput.edges[0].childProductId},2,50
      )`;
      await commitGrant.promise;
    });
    try {
      const staleStatement = Promise.resolve(
        competingOwner`UPDATE pos_tickets SET currency='USD' WHERE id=${ticketId}`,
      );
      await waitForAdvisoryWaiters(1);
      commitGrant.resolve();
      await stagedGrant;
      await expect(staleStatement).rejects.toMatchObject({ code: '23503' });
      expect(await owner`SELECT currency FROM pos_tickets WHERE id=${ticketId}`).toEqual([
        { currency: 'PEN' },
      ]);
    } finally {
      commitGrant.resolve();
      await stagedGrant.catch(() => undefined);
      await owner.unsafe(`
        DROP TRIGGER IF EXISTS pos_test_pause_ticket_update ON pos_tickets;
        DROP FUNCTION IF EXISTS pos_test_pause_ticket_update();
      `);
    }
  });

  it('rejects a relink after preflight with no operation row and replays an immutable legacy receipt', async () => {
    const prepared = await resolveWalletIdentityForAdmission(ctx, client);
    expect(prepared.clientKey).toBe(CLIENT_KEY);
    await owner`UPDATE crm_contacts SET party_id=${ALT_PARTY} WHERE id=${client.crmContactId}`;
    const rejectedId = crypto.randomUUID();
    await expect(
      createPlan(ctx, input({ operationId: rejectedId, clientKey: prepared.clientKey })),
    ).rejects.toMatchObject({ code: 'wallet_identity_changed' });
    expect(await lookupOwnPlanOperation(ctx, rejectedId)).toBeNull();
    expect(await planCount()).toBe(0);

    await owner`UPDATE crm_contacts SET party_id=${client.partyId} WHERE id=${client.crmContactId}`;
    const legacy = await createPlan(ctx, input());
    const legacyId = crypto.randomUUID();
    const legacyRequest = input({ operationId: legacyId, clientKey: undefined });
    const total = moneyNumber(legacyRequest.totalAmount, { numeric12: true });
    const operationHash = planRequestHash(legacyRequest, {
      total,
      dueSchedule: validateDueSchedule(legacyRequest.dueSchedule, total),
    });
    await owner`UPDATE pos_payment_plans SET operation_id=${legacyId},operation_hash=${operationHash},created_by=${ACTOR} WHERE id=${legacy.id}`;
    await owner`DELETE FROM parties WHERE id=${client.partyId}`;
    await owner`INSERT INTO pos_settings (org_id,currency) VALUES (${ORG},'JPY')`;
    expect(await createPlan(ctx, legacyRequest)).toMatchObject({ id: legacy.id, currency: 'PEN' });
    expect(await lookupOwnPlanOperation(ctx, legacyId)).toEqual({
      id: legacy.id,
      clientKey: CLIENT_KEY,
      identityVersion: 1,
    });
    expect(await planCount()).toBe(1);
  });
});

async function orderedRace(
  operationId: string,
  first: () => Promise<unknown>,
  second: () => Promise<unknown>,
) {
  let release!: () => void;
  let locked!: () => void;
  const lockReady = new Promise<void>((resolve) => {
    locked = resolve;
  });
  const releaseLock = new Promise<void>((resolve) => {
    release = resolve;
  });
  const blocker = owner.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify(['pos-plan-operation-v1', ORG, operationId])}, 0))`;
    locked();
    await releaseLock;
  });
  await lockReady;
  const outcomes: Promise<PromiseSettledResult<unknown>[]>[] = [];
  try {
    outcomes.push(Promise.allSettled([first()]));
    await waitForAdvisoryWaiters(1);
    outcomes.push(Promise.allSettled([second()]));
    await waitForAdvisoryWaiters(2);
  } finally {
    release();
    await blocker;
  }
  return (await Promise.all(outcomes)).flat();
}

describe('native plan operation admission', () => {
  it('keeps identical requests with distinct operation IDs independent and ignores caller actor overrides', async () => {
    const firstId = crypto.randomUUID();
    const secondId = crypto.randomUUID();
    const request = input({
      clientKey: CLIENT_KEY,
      actor: { id: OTHER_ACTOR, name: 'Untrusted presentation actor' },
    });
    const first = await createPlan(ctx, { ...request, operationId: firstId });
    const second = await createPlan(ctx, { ...request, operationId: secondId });
    expect(first.id).not.toBe(second.id);
    expect(first.createdBy).toBe(ACTOR);
    expect(second.createdBy).toBe(ACTOR);
    expect(await lookupOwnPlanOperation(ctx, firstId)).toEqual({
      id: first.id,
      clientKey: CLIENT_KEY,
      identityVersion: 2,
    });
    expect(await lookupOwnPlanOperation(ctx, secondId)).toEqual({
      id: second.id,
      clientKey: CLIENT_KEY,
      identityVersion: 2,
    });
    expect(await planCount()).toBe(2);
  });
  it('converges concurrent same-key creates and never exposes request identity in plan DTOs', async () => {
    const operationId = crypto.randomUUID();
    const request = input({ operationId, bookingId: BOOKING });
    const [a, b] = await orderedRace(
      operationId,
      () => createPlan(independentCtx(), request),
      () => createPlan(independentCtx(), request),
    );
    expect(a.status).toBe('fulfilled');
    expect(b.status).toBe('fulfilled');
    if (a.status !== 'fulfilled' || b.status !== 'fulfilled')
      throw new Error('Both creates must converge');
    expect(a.value).toEqual(b.value);
    expect(await planCount()).toBe(1);
    const receipt = await lookupOwnPlanOperation(ctx, operationId);
    expect(receipt).toEqual({
      id: (a.value as { id: string }).id,
      clientKey: CLIENT_KEY,
      identityVersion: 2,
    });
    const listed = await listPlans(ctx);
    const detail = await getPlan(ctx, receipt!.id);
    for (const projection of [
      a.value,
      b.value,
      ...listed,
      detail,
      await cancelPlan(ctx, receipt!.id),
    ]) {
      expect(projection).not.toHaveProperty('operationId');
      expect(projection).not.toHaveProperty('operationHash');
      expect(projection).not.toHaveProperty('operationVersion');
      expect(projection).not.toHaveProperty('operationClientKey');
    }
    expect(
      (await owner`SELECT payment_plan_id FROM sched_bookings WHERE id=${BOOKING}`)[0]
        .payment_plan_id,
    ).toBe(receipt!.id);
  });

  it('settles a keyed plan without exposing request identity through its nested detail projection', async () => {
    const operationId = crypto.randomUUID();
    const plan = await createPlan(ctx, input({ operationId }));
    await paid(plan.id, '100.00');
    const detail = await settlePlanIfPaid(ctx, plan.id);
    expect(detail).toMatchObject({ isPaid: true, remaining: 0, plan: { status: 'settled' } });
    expect(detail.plan).not.toHaveProperty('operationId');
    expect(detail.plan).not.toHaveProperty('operationHash');
    expect(
      await owner`SELECT operation_id, operation_hash, status FROM pos_payment_plans WHERE id=${plan.id}`,
    ).toEqual([
      {
        operation_id: operationId,
        operation_hash: expect.stringMatching(/^[0-9a-f]{64}$/),
        status: 'settled',
      },
    ]);
  });

  it('replays the original version-2 plan after cancellation, relink and settings change', async () => {
    const operationId = crypto.randomUUID();
    await owner`INSERT INTO pos_settings (org_id,currency) VALUES (${ORG},'USD')`;
    const request = input({ operationId, currency: undefined });
    const plan = await createPlan(ctx, request);
    expect(plan.currency).toBe('USD');
    await cancelPlan(ctx, plan.id);
    await owner`UPDATE crm_contacts SET party_id=${ALT_PARTY} WHERE id=${client.crmContactId}`;
    await owner`UPDATE pos_settings SET currency='JPY' WHERE org_id=${ORG}`;
    expect(await createPlan(ctx, request)).toMatchObject({
      id: plan.id,
      currency: 'USD',
      status: 'cancelled',
    });
    expect(await planCount()).toBe(1);
  });

  it('rejects changed intent and another actor while allowing the same key in another organization', async () => {
    const operationId = crypto.randomUUID();
    const request = input({ operationId });
    const plan = await createPlan(ctx, request);
    for (const patch of [
      { totalAmount: 101 },
      { note: 'changed' },
      { title: 'Other' },
      { currency: 'USD' },
      { client: { partyId: crypto.randomUUID() } },
    ]) {
      await expect(createPlan(ctx, { ...request, ...patch })).rejects.toMatchObject({
        code: 'operation_conflict',
      });
    }
    const stranger = independentCtx(ORG, OTHER_ACTOR);
    await expect(createPlan(stranger, request)).rejects.toMatchObject({
      code: 'operation_conflict',
    });
    await expect(cancelPlanOperation(stranger, operationId)).rejects.toMatchObject({
      code: 'operation_conflict',
    });
    expect(await lookupOwnPlanOperation(stranger, operationId)).toBeNull();
    expect(await lookupOwnPlanOperation(independentCtx(OTHER), operationId)).toBeNull();
    const other = await createPlan(independentCtx(OTHER), {
      ...request,
      client: { partyId: OTHER_PARTY, crmContactId: OTHER_CONTACT },
      clientKey: `party:${OTHER_PARTY}`,
    });
    expect(other.id).not.toBe(plan.id);
    expect(await planCount()).toBe(2);
  });

  it('leaves no receipt after booking-link rollback and permits a later valid retry with that key', async () => {
    const operationId = crypto.randomUUID();
    const request = input({ operationId, bookingId: FOREIGN_BOOKING });
    await expect(createPlan(ctx, request)).rejects.toMatchObject({ code: 'not_found' });
    expect(await lookupOwnPlanOperation(ctx, operationId)).toBeNull();
    expect(await planCount()).toBe(0);
    await owner`UPDATE sched_bookings SET org_id=${ORG} WHERE id=${FOREIGN_BOOKING}`;
    const plan = await createPlan(ctx, request);
    expect(await lookupOwnPlanOperation(ctx, operationId)).toEqual({
      id: plan.id,
      clientKey: CLIENT_KEY,
      identityVersion: 2,
    });
  });

  it('cancellation wins its lock order and fences every delayed create without cancelling other plans', async () => {
    const operationId = crypto.randomUUID();
    const [cancelled, create] = await orderedRace(
      operationId,
      () => cancelPlanOperation(independentCtx(), operationId),
      () => createPlan(independentCtx(), input({ operationId })),
    );
    expect(cancelled).toEqual({ status: 'fulfilled', value: { status: 'cancelled' } });
    expect(create).toMatchObject({ status: 'rejected', reason: { code: 'operation_cancelled' } });
    expect(await cancelPlanOperation(ctx, operationId)).toEqual({ status: 'cancelled' });
    await expect(createPlan(ctx, input({ operationId }))).rejects.toMatchObject({
      code: 'operation_cancelled',
    });
    await expect(
      cancelPlanOperation(independentCtx(ORG, OTHER_ACTOR), operationId),
    ).rejects.toMatchObject({ code: 'operation_conflict' });
    await expect(
      createPlan(independentCtx(ORG, OTHER_ACTOR), input({ operationId })),
    ).rejects.toMatchObject({ code: 'operation_conflict' });
    expect(await planCount()).toBe(0);
  });

  it('create wins its lock order and cancellation returns the committed receipt without changing agreement state', async () => {
    const operationId = crypto.randomUUID();
    const [create, cancelled] = await orderedRace(
      operationId,
      () => createPlan(independentCtx(), input({ operationId })),
      () => cancelPlanOperation(independentCtx(), operationId),
    );
    expect(create.status).toBe('fulfilled');
    if (create.status !== 'fulfilled') throw new Error('Create must commit');
    const id = (create.value as { id: string }).id;
    expect(cancelled).toEqual({
      status: 'fulfilled',
      value: { status: 'committed', plan: { id } },
    });
    expect((await owner`SELECT status FROM pos_payment_plans WHERE id=${id}`)[0].status).toBe(
      'open',
    );
    expect((await owner`SELECT count(*) AS n FROM pos_plan_operation_cancellations`)[0].n).toBe(
      '0',
    );
  });

  it('enforces paired key hash actor constraints and per-organization uniqueness in production DDL', async () => {
    const operationId = crypto.randomUUID();
    const plan = await createPlan(ctx, input({ operationId }));
    for (const mutation of [
      `UPDATE pos_payment_plans SET operation_hash=NULL WHERE id='${plan.id}'`,
      `UPDATE pos_payment_plans SET operation_id=NULL WHERE id='${plan.id}'`,
      `UPDATE pos_payment_plans SET operation_hash='invalid' WHERE id='${plan.id}'`,
      `UPDATE pos_payment_plans SET created_by=NULL WHERE id='${plan.id}'`,
    ])
      await expect(owner.unsafe(mutation)).rejects.toMatchObject({ code: '23514' });
    const legacy = await createPlan(ctx, input());
    await expect(
      owner`UPDATE pos_payment_plans SET operation_id=${operationId},operation_hash=${'a'.repeat(64)},created_by=${ACTOR} WHERE id=${legacy.id}`,
    ).rejects.toMatchObject({ code: '23505' });
    expect(await planCount()).toBe(2);
  });

  it('denies browser tombstone access and tenant update delete or cross-organization insert under forced RLS', async () => {
    const operationId = crypto.randomUUID();
    await cancelPlanOperation(ctx, operationId);
    const privileges =
      await owner`SELECT rolname, has_table_privilege(rolname, ${`${fixtureSchema}.pos_plan_operation_cancellations`}, 'SELECT') AS read, has_table_privilege(rolname, ${`${fixtureSchema}.pos_plan_operation_cancellations`}, 'INSERT') AS write, has_table_privilege(rolname, ${`${fixtureSchema}.pos_plan_operation_cancellations`}, 'UPDATE,DELETE,TRUNCATE') AS mutate FROM pg_roles WHERE rolname IN ('anon','authenticated','app_ledger') ORDER BY rolname`;
    expect(privileges).toEqual([
      { rolname: 'anon', read: false, write: false, mutate: false },
      { rolname: 'app_ledger', read: true, write: true, mutate: false },
      { rolname: 'authenticated', read: false, write: false, mutate: false },
    ]);
    for (const query of [
      `UPDATE pos_plan_operation_cancellations SET created_by='${OTHER_ACTOR}'`,
      'DELETE FROM pos_plan_operation_cancellations',
      `INSERT INTO pos_plan_operation_cancellations VALUES ('${OTHER}','${crypto.randomUUID()}','${ACTOR}',now())`,
    ])
      await expect(
        owner.begin(async (tx) => {
          await tx`SELECT set_config('role','app_ledger',true),set_config('app.current_org_id',${ORG},true)`;
          return tx.unsafe(query);
        }),
      ).rejects.toMatchObject({ code: '42501' });
    const foreignRows = await owner.begin(async (tx) => {
      await tx`SELECT set_config('role','app_ledger',true),set_config('app.current_org_id',${OTHER},true)`;
      return tx`SELECT * FROM pos_plan_operation_cancellations`;
    });
    expect(foreignRows).toHaveLength(0);
    expect((await owner`SELECT count(*) AS n FROM pos_plan_operation_cancellations`)[0].n).toBe(
      '1',
    );
  });

  it('requires a canonical authenticated actor for keyed operations while preserving legacy creation', async () => {
    const operationId = crypto.randomUUID();
    const anonymous = { ...ctx, profileId: undefined };
    await expect(createPlan(anonymous, input({ operationId }))).rejects.toMatchObject({
      code: 'operation_actor_required',
    });
    await expect(lookupOwnPlanOperation(anonymous, operationId)).rejects.toMatchObject({
      code: 'operation_actor_required',
    });
    await expect(cancelPlanOperation(anonymous, operationId)).rejects.toMatchObject({
      code: 'operation_actor_required',
    });
    expect(await planCount()).toBe(0);
    expect(await createPlan(anonymous, input())).toMatchObject({ createdBy: null });
  });
});

describe('native payment change to or from store credit', () => {
  const actor = { id: ACTOR, name: 'Fixture actor' };
  const method = { enabled: true, takesTendered: false, drawsOnCredit: false };
  const cash = { ...method, id: 'cash', label: 'Cash', takesTendered: true };
  const card = { ...method, id: 'card', label: 'Card' };
  const plin = { ...method, id: 'plin', label: 'Plin' };
  const saldo = { ...method, id: 'saldo', label: 'Store credit', drawsOnCredit: true };
  const all = [cash, card, plin, saldo];
  const setMethods = (methods: object[]) =>
    owner`INSERT INTO pos_settings (org_id,methods) VALUES (${ORG},${JSON.stringify(methods)}::text::jsonb)
      ON CONFLICT (org_id) DO UPDATE SET methods=excluded.methods`;

  interface Case {
    paid: Record<string, number>;
    /** What the sale took from the client's credit, as its ledger row says. */
    spent: number;
    from: string;
    to: string;
    /** The methods in settings when the change is asked for. */
    now?: object[];
    /** Payments that were already changed before the refusal existed, by their method now. */
    was?: Record<string, { changedFrom: string }>;
    /** The payments the sale stamped as paid with credit, by their method now. */
    stamped?: string[];
  }

  /** A sale of 100 to a client with 100 of credit, then one change through the real service. */
  async function change(sale: Case, till: 'open' | 'closed') {
    const stamped = sale.stamped ?? (sale.spent ? ['saldo'] : []);
    await owner`DELETE FROM pos_shifts WHERE org_id=${ORG}`;
    const start = await creditBalance(ctx, client);
    if (start !== 100)
      await addLedgerEntry(ctx, { client, kind: 'adjustment', amount: 100 - start });
    const ticketId = crypto.randomUUID();
    const shiftId = crypto.randomUUID();
    await owner`INSERT INTO pos_shifts (id,org_id,status,opened_by) VALUES (${shiftId},${ORG},${till},${ACTOR})`;
    if (till === 'closed')
      await owner`INSERT INTO pos_shifts (org_id,status,opened_by) VALUES (${ORG},'open',${ACTOR})`;
    await owner`INSERT INTO pos_tickets (id,org_id,human_id,shift_id,party_id,status,subtotal,total,created_by)
      VALUES (${ticketId},${ORG},${`T-${ticketId.slice(0, 8)}`},${shiftId},${client.partyId},'submitted',100,100,${ACTOR})`;
    for (const [id, amount] of Object.entries(sale.paid))
      await owner`INSERT INTO pos_payments (org_id,ticket_id,shift_id,method,amount,metadata)
        VALUES (${ORG},${ticketId},${shiftId},${id},${amount},${JSON.stringify({
          ...(stamped.includes(id) && { paidWithCredit: true }),
          ...sale.was?.[id],
        })}::text::jsonb)`;
    if (sale.spent)
      await withOrgCore(ctx, (tx) =>
        addLedgerEntryInTx(tx, ORG, {
          client,
          kind: 'redemption',
          amount: -sale.spent,
          currency: 'PEN',
          ticketId,
        }),
      );
    await setMethods(sale.now ?? all);
    const [payment] =
      await owner`SELECT id FROM pos_payments WHERE ticket_id=${ticketId} AND method=${sale.from}`;
    const written = async () => ({
      payments:
        await owner`SELECT * FROM pos_payments WHERE ticket_id=${ticketId} ORDER BY amount, method`,
      ledger:
        await owner`SELECT * FROM pos_client_ledger WHERE org_id=${ORG} ORDER BY created_at, id`,
      audit: await owner`SELECT * FROM doc_audit_log WHERE ref_id=${ticketId}`,
    });
    const before = await written();
    const result = await changePaymentMethod(ctx, ticketId, payment.id, {
      method: sale.to,
      reason: 'wrong method',
      actor,
      canCorrectClosed: true,
    }).then(
      ({ path }) => path,
      (e: { code?: string }) => e.code,
    );
    const after = await written();
    return {
      result,
      unchanged: JSON.stringify(after) === JSON.stringify(before),
      payments: after.payments.map((p) => `${p.method} ${Number(p.amount)}`),
      audited: after.audit.length,
    };
  }

  /** Sold with 50 of credit (now cash) and 50 of Plin (now card): the last change alone
   *  names the wrong one. */
  const changedTwice = {
    stamped: ['cash'],
    was: { cash: { changedFrom: 'plin' }, card: { changedFrom: 'saldo' } },
  };
  /** After the sale the settings swapped what is credit and what is not. */
  const swapped = {
    paid: { saldo: 50, plin: 20, card: 30 },
    spent: 50,
    now: [
      cash,
      { ...saldo, drawsOnCredit: false },
      { ...plin, drawsOnCredit: true },
      { ...card, drawsOnCredit: true },
    ],
  };
  const refused: [string, Case][] = [
    ['cash to credit', { paid: { cash: 100 }, spent: 0, from: 'cash', to: 'saldo' }],
    ['credit to cash', { paid: { saldo: 100 }, spent: 100, from: 'saldo', to: 'cash' }],
    ['credit to Plin', { paid: { saldo: 100 }, spent: 100, from: 'saldo', to: 'plin' }],
    [
      'the credit part of a mixed payment',
      { paid: { saldo: 40, cash: 60 }, spent: 40, from: 'saldo', to: 'card' },
    ],
    [
      'the cash part of a mixed payment to credit',
      { paid: { saldo: 40, cash: 60 }, spent: 40, from: 'cash', to: 'saldo' },
    ],
    [
      'credit whose method was removed from settings',
      {
        paid: { saldo: 40, cash: 60 },
        spent: 40,
        from: 'saldo',
        to: 'cash',
        now: [cash, card, plin],
      },
    ],
    [
      'credit whose method no longer uses credit',
      {
        paid: { saldo: 100 },
        spent: 100,
        from: 'saldo',
        to: 'cash',
        now: [cash, { ...saldo, drawsOnCredit: false }],
      },
    ],
    [
      'credit that was already moved to cash',
      {
        paid: { cash: 100 },
        spent: 100,
        from: 'cash',
        to: 'card',
        was: { cash: { changedFrom: 'saldo' } },
        stamped: ['cash'],
      },
    ],
    [
      'the credit part when both payments were changed twice',
      { paid: { cash: 50, card: 50 }, spent: 50, from: 'cash', to: 'plin', ...changedTwice },
    ],
    [
      'the credit part when settings swapped what uses credit',
      { ...swapped, from: 'saldo', to: 'cash' },
    ],
    [
      'the credit part of a sale without a stamp',
      { paid: { saldo: 50, cash: 50 }, spent: 50, from: 'saldo', to: 'card', stamped: [] },
    ],
    [
      'the cash part of a sale with credit but without a stamp',
      { paid: { saldo: 50, cash: 50 }, spent: 50, from: 'cash', to: 'card', stamped: [] },
    ],
    [
      'the old credit method nobody has set up yet',
      {
        paid: { cash: 100 },
        spent: 0,
        from: 'cash',
        to: 'credit',
        now: [cash, { id: 'credit', label: 'Credit', enabled: true, takesTendered: false }],
      },
    ],
  ];
  it.each(refused)('refuses %s and writes nothing', async (_name, sale) => {
    for (const till of ['open', 'closed'] as const)
      expect(await change(sale, till), till).toMatchObject({
        result: 'store_credit_change',
        unchanged: true,
      });
  });

  const allowed: [string, Case, open: string[], closed: string[]][] = [
    [
      'cash to card',
      { paid: { cash: 100 }, spent: 0, from: 'cash', to: 'card' },
      ['card 100'],
      ['card 100', 'cash -100', 'cash 100'],
    ],
    [
      'the cash part of a sale that also used credit',
      { paid: { saldo: 50, cash: 50 }, spent: 50, from: 'cash', to: 'card' },
      ['card 50', 'saldo 50'],
      ['card 50', 'cash -50', 'cash 50', 'saldo 50'],
    ],
    [
      'the cash part when the credit method was removed from settings',
      { paid: { saldo: 40, cash: 60 }, spent: 40, from: 'cash', to: 'card', now: [cash, card] },
      ['card 60', 'saldo 40'],
      ['card 60', 'cash -60', 'cash 60', 'saldo 40'],
    ],
    [
      'a removed method next to a payment with credit',
      { paid: { saldo: 40, plin: 60 }, spent: 40, from: 'plin', to: 'card', now: [card, saldo] },
      ['card 60', 'saldo 40'],
      ['card 60', 'plin -60', 'plin 60', 'saldo 40'],
    ],
    [
      'a payment from before its method used credit',
      {
        paid: { plin: 100 },
        spent: 0,
        from: 'plin',
        to: 'card',
        now: [card, { ...plin, drawsOnCredit: true }],
      },
      ['card 100'],
      ['card 100', 'plin -100', 'plin 100'],
    ],
    [
      'the other part when both payments were changed twice',
      { paid: { cash: 50, card: 50 }, spent: 50, from: 'card', to: 'plin', ...changedTwice },
      ['cash 50', 'plin 50'],
      ['card -50', 'card 50', 'cash 50', 'plin 50'],
    ],
    [
      'the other part when settings swapped what uses credit',
      { ...swapped, from: 'plin', to: 'cash' },
      ['card 30', 'cash 20', 'saldo 50'],
      ['card 30', 'cash 20', 'plin -20', 'plin 20', 'saldo 50'],
    ],
  ];
  it.each(allowed)('still changes %s', async (_name, sale, open, closed) => {
    for (const [till, payments] of [
      ['open', open],
      ['closed', closed],
    ] as const) {
      const done = await change(sale, till);
      expect(done).toMatchObject({ result: till, audited: 1 });
      expect(done.payments.sort()).toEqual(payments);
    }
  });

  it('refuses a method that becomes store credit while the change waits for the settings', async () => {
    await setMethods(all);
    const { ticketId } = await seedCashTicket();
    const [payment] = await owner`SELECT * FROM pos_payments WHERE ticket_id=${ticketId}`;
    const ready = deferred();
    const release = deferred();
    const settingsChange = owner.begin(async (tx) => {
      await tx`UPDATE pos_settings SET methods=${JSON.stringify([cash, { ...card, drawsOnCredit: true }])}::text::jsonb
        WHERE org_id=${ORG}`;
      ready.resolve();
      await release.promise;
    });
    await ready.promise;
    const correction = changePaymentMethod(independentCtx(), ticketId, payment.id, {
      method: 'card',
      reason: 'wrong method',
      actor,
      canCorrectClosed: true,
    }).then(
      () => 'changed',
      (e: { code?: string }) => e.code,
    );
    try {
      await waitForAdvisoryWaiters(1);
    } finally {
      release.resolve();
      await settingsChange;
    }
    expect(await correction).toBe('store_credit_change');
    expect(await owner`SELECT * FROM pos_payments WHERE ticket_id=${ticketId}`).toEqual([payment]);
  });

  it('a settings change waits for a payment change that waits for its sale, and both finish', async () => {
    await setMethods(all);
    const { ticketId } = await seedCashTicket();
    const [payment] = await owner`SELECT id FROM pos_payments WHERE ticket_id=${ticketId}`;
    const ready = deferred();
    const release = deferred();
    // Stands in for a void: it holds the sale and never asks for the settings lock.
    const saleHolder = withOrgCore(independentCtx(), async (tx) => {
      await tx.execute(sql`SELECT id FROM pos_tickets WHERE id=${ticketId} FOR UPDATE`);
      ready.resolve();
      await release.promise;
    });
    await ready.promise;
    const correction = changePaymentMethod(independentCtx(), ticketId, payment.id, {
      method: 'card',
      reason: 'wrong method',
      actor,
      canCorrectClosed: true,
    });
    let settingsChange: Promise<unknown> = Promise.resolve();
    try {
      await waitForRowLockWaiters(1);
      settingsChange = setMethods([cash, { ...card, drawsOnCredit: true }]).then(() => 'saved');
      await waitForAdvisoryWaiters(1);
    } finally {
      release.resolve();
      await saleHolder;
    }
    expect(await correction).toEqual({ path: 'open' });
    expect(await settingsChange).toBe('saved');
  });
});

describe('native shift close below zero', () => {
  const actor = { id: ACTOR, name: 'Fixture actor' };
  const setShiftMode = (mode: string) =>
    owner`INSERT INTO pos_settings (org_id,shift_mode) VALUES (${ORG},${mode})`;
  const openTill = async () => {
    const id = crypto.randomUUID();
    await owner`INSERT INTO pos_shifts (id,org_id,status,opened_by) VALUES (${id},${ORG},'open',${ACTOR})`;
    return id;
  };
  async function sell(shiftId: string, paid: Record<string, number>) {
    const id = crypto.randomUUID();
    const total = Object.values(paid).reduce((sum, amount) => sum + amount, 0);
    await owner`INSERT INTO pos_tickets (id,org_id,human_id,shift_id,status,subtotal,total,created_by)
      VALUES (${id},${ORG},${`T-${id.slice(0, 8)}`},${shiftId},'submitted',${total},${total},${ACTOR})`;
    for (const [method, amount] of Object.entries(paid))
      await owner`INSERT INTO pos_payments (org_id,ticket_id,shift_id,method,amount)
        VALUES (${ORG},${id},${shiftId},${method},${amount})`;
    return id;
  }
  /** Yesterday's sale, its closed till, and today's till after the refund. */
  async function refundNextDay(paid: Record<string, number>) {
    await owner`DELETE FROM pos_shifts WHERE org_id=${ORG}`;
    const ticketId = await sell(await openTill(), paid);
    await closeShift(ctx, { counted: { cash: paid.cash ?? 0 }, actor });
    const till = await openTill();
    await voidTicket(ctx, ticketId, actor, { refund: 'cash' });
    return till;
  }
  const stored = async (id: string) =>
    (
      await owner`SELECT status, expected, counted, cash_count_due FROM pos_shifts WHERE id=${id}`
    )[0];

  it.each([
    ['nothing sold since', { plin: 100 }, {}, { plin: -100 }],
    ['partly covered by new sales', { plin: 100 }, { plin: 30 }, { plin: -70 }],
    ['fully covered by new sales', { plin: 100 }, { plin: 130 }, { plin: 30 }],
    ['two methods below zero', { plin: 60, card: 40 }, {}, { plin: -60, card: -40 }],
  ])('closes after a refund of yesterday: %s', async (_name, paid, sold, total) => {
    const till = await refundNextDay(paid);
    if (Object.keys(sold).length) await sell(till, sold);
    const closed = await closeShift(ctx, { counted: {}, actor });
    // The register's own total is the count of a method nobody counts.
    expect(closed).toMatchObject({ id: till, status: 'closed', expected: total, counted: total });
    expect(await stored(till)).toMatchObject({ status: 'closed', expected: total, counted: total });
    // History reads the same record.
    expect((await listShifts(ctx)).find((s) => s.id === till)).toMatchObject({
      expected: total,
      counted: total,
    });
  });

  it('still refuses a negative count typed by a person', async () => {
    const till = await refundNextDay({ cash: 50, plin: 50 });
    await expect(closeShift(ctx, { counted: { cash: -50 }, actor })).rejects.toMatchObject({
      code: 'invalid_amount',
    });
    expect((await stored(till)).status).toBe('open');
    const closed = await closeShift(ctx, { counted: { cash: 0 }, actor });
    expect(closed).toMatchObject({
      expected: { cash: -50, plin: -50 },
      counted: { cash: 0, plin: -50 },
    });
  });

  it('keeps history readable after the first sale of the day closed that till', async () => {
    await setShiftMode('auto');
    const till = await refundNextDay({ plin: 100 });
    await owner`UPDATE pos_shifts SET opened_at=now() - interval '2 days' WHERE id=${till}`;
    const settings = await getPosSettings(ctx);
    await withOrgCore(ctx, (tx) => lockedOpenShiftInTx(tx, ORG, ACTOR, settings));
    expect((await listShifts(ctx)).find((s) => s.id === till)).toMatchObject({
      status: 'closed',
      expected: { plin: -100 },
      counted: { plin: -100 },
    });
  });

  it('closes automatically below zero, then takes only a nonnegative cash count', async () => {
    const till = await refundNextDay({ cash: 50 });
    await closeShift(ctx, { counted: {}, countedFromExpected: true, actor });
    expect(await stored(till)).toMatchObject({ counted: { cash: -50 }, cash_count_due: true });
    await expect(
      recordShiftCashCount(ctx, till, { counted: { cash: -50 }, actor }),
    ).rejects.toMatchObject({ code: 'invalid_amount' });
    const saved = await recordShiftCashCount(ctx, till, { counted: { cash: 0 }, actor });
    expect(saved).toMatchObject({ expected: { cash: -50 }, counted: { cash: 0 } });
    expect((await stored(till)).cash_count_due).toBe(false);
  });
});

describe('native shift close admission', () => {
  const actor = { id: ACTOR, name: 'Fixture actor' };

  async function seedShiftSale() {
    const shiftId = crypto.randomUUID();
    const ticketId = crypto.randomUUID();
    const paymentId = crypto.randomUUID();
    await owner`INSERT INTO pos_shifts (id,org_id,status,opened_by) VALUES (${shiftId},${ORG},'open',${ACTOR})`;
    await owner`INSERT INTO pos_tickets (id,org_id,human_id,shift_id,status,subtotal,total,currency,created_by)
      VALUES (${ticketId},${ORG},${`T-${ticketId.slice(0, 8)}`},${shiftId},'submitted',30,30,'PEN',${ACTOR})`;
    await owner`INSERT INTO pos_payments (id,org_id,ticket_id,shift_id,method,amount)
      VALUES (${paymentId},${ORG},${ticketId},${shiftId},'cash',30)`;
    return { shiftId, ticketId, paymentId };
  }

  /** A transaction that holds the shift row the way a sale does, until released. */
  function holdShiftShared(
    shiftId: string,
    during?: (tx: postgres.TransactionSql) => Promise<unknown>,
  ) {
    const ready = deferred();
    const release = deferred();
    const done = owner.begin(async (tx) => {
      await tx`SELECT id FROM pos_shifts WHERE id=${shiftId} FOR SHARE`;
      await during?.(tx);
      ready.resolve();
      await release.promise;
    });
    return { ready: ready.promise, release: release.resolve, done };
  }

  it('closes a shift once when two closes race and stores the winner count', async () => {
    const { shiftId } = await seedShiftSale();
    const holder = holdShiftShared(shiftId);
    await holder.ready;
    const counts = [10, 20];
    const closes = counts.map((cash) =>
      closeShift(independentCtx(), { counted: { cash }, actor, shiftId }),
    );
    try {
      await waitForRowLockWaiters(2);
      holder.release();
      await holder.done;
      const results = await Promise.allSettled(closes);
      const winners = results.flatMap((result, i) => (result.status === 'fulfilled' ? [i] : []));
      expect(winners).toHaveLength(1);
      expect(results[1 - winners[0]]).toMatchObject({
        status: 'rejected',
        reason: { code: 'no_open_shift' },
      });
      expect(
        await owner`SELECT status, counted->>'cash' AS cash FROM pos_shifts WHERE id=${shiftId}`,
      ).toEqual([{ status: 'closed', cash: String(counts[winners[0]]) }]);
    } finally {
      holder.release();
      await Promise.allSettled([holder.done, ...closes]);
    }
  });

  it('waits for a sale holding the shift and counts the payment it committed', async () => {
    const { shiftId, ticketId } = await seedShiftSale();
    const holder = holdShiftShared(
      shiftId,
      (tx) =>
        tx`INSERT INTO pos_payments (org_id,ticket_id,shift_id,method,amount) VALUES (${ORG},${ticketId},${shiftId},'card',12.5)`,
    );
    await holder.ready;
    const closing = closeShift(independentCtx(), {
      counted: { cash: 30, card: 999 },
      actor,
      shiftId,
    });
    try {
      await waitForRowLockWaiters(1);
      holder.release();
      await holder.done;
      const closed = await closing;
      expect(closed.expected).toEqual({ cash: 30, card: 12.5 });
      // A method the till does not count is recorded at the server's total.
      expect(closed.counted).toMatchObject({ cash: 30, card: 12.5, yape: 0 });
    } finally {
      holder.release();
      await Promise.allSettled([holder.done, closing]);
    }
  });

  it('makes a close wait for a payment-method correction on the same shift', async () => {
    const { shiftId, ticketId, paymentId } = await seedShiftSale();
    // Parks the correction at its audit insert, after it read the shift.
    const auditReady = deferred();
    const releaseAudit = deferred();
    const auditGate = owner.begin(async (tx) => {
      await tx`LOCK TABLE doc_audit_log IN EXCLUSIVE MODE`;
      auditReady.resolve();
      await releaseAudit.promise;
    });
    await auditReady.promise;
    const correcting = changePaymentMethod(independentCtx(), ticketId, paymentId, {
      method: 'card',
      reason: 'wrong tender',
      actor,
      canCorrectClosed: false,
    });
    let closing: ReturnType<typeof closeShift> | undefined;
    try {
      await waitForRowLockWaiters(1, ['relation']);
      closing = closeShift(independentCtx(), { counted: { cash: 0 }, actor, shiftId });
      await waitForRowLockWaiters(1);
      releaseAudit.resolve();
      await auditGate;
      await expect(correcting).resolves.toEqual({ path: 'open' });
      expect((await closing).expected).toEqual({ cash: 0, card: 30 });
    } finally {
      releaseAudit.resolve();
      await Promise.allSettled([auditGate, correcting, closing]);
    }
  });
});

describe('native payments that never arrived', () => {
  const PAID_AT = '2026-12-20T17:00:00Z';
  type Till = 'open' | 'closed';

  // One open till per person: a till left by another case would take the refund.
  beforeEach(async () => {
    await owner`DELETE FROM pos_shifts WHERE org_id=${ORG}`;
  });

  /** A sale paid with the given amounts. In `closed`, its till is closed with
   *  saved totals and the actor has another till open now. */
  async function seedSale(till: Till, paidWith: Record<string, number>) {
    const saleShift = crypto.randomUUID();
    const nowShift = till === 'open' ? saleShift : crypto.randomUUID();
    const ticketId = crypto.randomUUID();
    const total = Object.values(paidWith).reduce((sum, amount) => sum + amount, 0);
    const saved = till === 'closed' ? JSON.stringify(paidWith) : null;
    await owner`INSERT INTO pos_shifts (id,org_id,status,opened_by,closed_at,expected,counted)
      VALUES (${saleShift},${ORG},${till},${ACTOR},${till === 'closed' ? PAID_AT : null},
        ${saved}::text::jsonb,${saved}::text::jsonb)`;
    if (till === 'closed')
      await owner`INSERT INTO pos_shifts (id,org_id,status,opened_by) VALUES (${nowShift},${ORG},'open',${ACTOR})`;
    await owner`INSERT INTO pos_tickets (id,org_id,human_id,shift_id,party_id,crm_contact_id,status,subtotal,total,currency,created_by)
      VALUES (${ticketId},${ORG},${`T-${ticketId.slice(0, 8)}`},${saleShift},${client.partyId},${client.crmContactId},
        'submitted',${total},${total},'PEN',${ACTOR})`;
    const paymentIds: Record<string, string> = {};
    for (const [method, amount] of Object.entries(paidWith)) {
      paymentIds[method] = crypto.randomUUID();
      await owner`INSERT INTO pos_payments (id,org_id,ticket_id,shift_id,method,amount,paid_at)
        VALUES (${paymentIds[method]},${ORG},${ticketId},${saleShift},${method},${amount},${PAID_AT})`;
    }
    return { saleShift, nowShift, ticketId, paymentIds };
  }

  /** Every reader that adds up payments, and what the client is owed. */
  async function read(sale: { saleShift: string; nowShift: string; ticketId: string }) {
    const rows = await listPaymentsFor(ctx, { shiftIds: [sale.saleShift, sale.nowShift] });
    const { methodTotals, neverArrivedAfterClose } = foldPayments(rows);
    const dataset = DATASETS.find((d) => d.id === 'pos.payments')!;
    const { sql: query } = compile(
      { dataset: dataset.id, aggregate: [{ fn: 'sum', col: 'amount', as: 'income' }] },
      dataset,
      { orgId: ORG },
    );
    const [{ income }] = (await withOrgCore(ctx, (tx) => tx.execute(query))) as unknown as {
      income: string | null;
    }[];
    const summary = await shiftSummary(ctx, sale.saleShift);
    const [saved] =
      await owner`SELECT expected, counted FROM pos_shifts WHERE id=${sale.saleShift}`;
    // The till banner, the banner's income menu and the history page agree.
    const listed = (await listShiftPayments(ctx, sale.saleShift)).reduce((s, p) => s + p.amount, 0);
    const sum = (byMethod: Record<string, number> = {}) =>
      Object.values(byMethod).reduce((s, amount) => s + amount, 0);
    expect(sum(summary.byMethod)).toBe(listed);
    expect(sum(methodTotals[sale.saleShift])).toBe(listed);
    return {
      saleTill: listed,
      nowTill: sum(methodTotals[sale.nowShift]),
      income: Number(income ?? 0),
      credit: await creditBalance(ctx, client),
      saved,
      later: neverArrivedAfterClose[sale.saleShift] ?? {},
    };
  }

  const neverArrivedRows = (ticketId: string) =>
    owner`SELECT method, amount::text AS amount, metadata->'neverArrived' AS mark
      FROM pos_payments WHERE ticket_id=${ticketId} AND metadata->'neverArrived' IS NOT NULL ORDER BY method`;

  const cases = [
    // [choice, till, void options, sale's till, till open now, income, client credit]
    ['returned', 'open', { refund: 'cash' }, 0, 0, 0, 0],
    ['returned', 'closed', { refund: 'cash' }, 100, -100, 0, 0],
    ['kept as credit', 'open', { refund: 'credit' }, 100, 100, 100, 100],
    ['kept as credit', 'closed', { refund: 'credit' }, 100, 0, 100, 100],
    ['kept', 'open', { refund: 'none' }, 100, 100, 100, 0],
    ['kept', 'closed', { refund: 'none' }, 100, 0, 100, 0],
    ['never arrived', 'open', 'never', 0, 0, 0, 0],
    ['never arrived', 'closed', 'never', 0, 0, 0, 0],
  ] as const;
  it.each(cases)(
    'money %s, %s till: tills, income and client credit agree',
    async (_choice, till, how, saleTill, nowTill, income, credit) => {
      const sale = await seedSale(till, { plin: 100 });
      const opts =
        how === 'never' ? { refund: 'none' as const, neverArrived: [sale.paymentIds.plin] } : how;
      await voidTicket(ctx, sale.ticketId, fixtureActor, opts);
      const after = await read(sale);
      expect(after).toMatchObject({ saleTill, nowTill, income, credit });
      // What was counted at closing is never rewritten.
      const saved = till === 'closed' ? { plin: 100 } : null;
      expect(after.saved).toEqual({ expected: saved, counted: saved });
      expect(after.later).toEqual(how === 'never' && till === 'closed' ? { plin: 100 } : {});
      // The payment row itself is kept, with who said so and when.
      const marks = await neverArrivedRows(sale.ticketId);
      expect(marks).toEqual(
        how === 'never'
          ? [
              {
                method: 'plin',
                amount: '100',
                mark: {
                  at: expect.any(String),
                  by: ACTOR,
                  byName: 'Fixture actor',
                  afterClose: till === 'closed',
                },
              },
            ]
          : [],
      );
    },
  );

  it('mixed payment: the one that never arrived leaves the totals, the other is returned', async () => {
    const sale = await seedSale('closed', { card: 40, plin: 60 });
    await voidTicket(ctx, sale.ticketId, fixtureActor, {
      refund: 'cash',
      neverArrived: [sale.paymentIds.plin],
      reason: 'no transfer in the bank',
    });
    expect(await read(sale)).toMatchObject({
      saleTill: 40,
      nowTill: -40,
      income: 0,
      credit: 0,
      later: { plin: 60 },
    });
    expect(await neverArrivedRows(sale.ticketId)).toMatchObject([
      { method: 'plin', mark: { reason: 'no transfer in the bank' } },
    ]);
  });

  it('mixed payment: only the money that arrived becomes client credit', async () => {
    const sale = await seedSale('open', { card: 40, plin: 60 });
    await voidTicket(ctx, sale.ticketId, fixtureActor, {
      refund: 'credit',
      neverArrived: [sale.paymentIds.plin],
    });
    expect(await read(sale)).toMatchObject({ saleTill: 40, income: 40, credit: 40 });
  });

  it('a second void writes nothing, even with another answer', async () => {
    const sale = await seedSale('open', { plin: 100 });
    await voidTicket(ctx, sale.ticketId, fixtureActor, { refund: 'none' });
    await expect(
      voidTicket(ctx, sale.ticketId, fixtureActor, {
        refund: 'cash',
        neverArrived: [sale.paymentIds.plin],
      }),
    ).rejects.toMatchObject({ code: 'already_void' });
    expect(await neverArrivedRows(sale.ticketId)).toEqual([]);
    expect(await read(sale)).toMatchObject({ saleTill: 100, income: 100, credit: 0 });
  });

  it.each(['open', 'closed'] as const)(
    'marks the payment of a sale already voided without a refund, %s till, once',
    async (till) => {
      const sale = await seedSale(till, { plin: 100 });
      await voidTicket(ctx, sale.ticketId, fixtureActor, { refund: 'none' });
      const mark = () =>
        markPaymentsNeverArrived(independentCtx(), sale.ticketId, {
          paymentIds: [sale.paymentIds.plin],
          actor: fixtureActor,
        });
      await Promise.all([mark(), mark()]);
      const [first] = await neverArrivedRows(sale.ticketId);
      await mark();
      expect(await neverArrivedRows(sale.ticketId)).toEqual([first]);
      expect(
        await owner`SELECT count(*)::int AS n FROM doc_audit_log WHERE ref_id=${sale.ticketId}`,
      ).toEqual([{ n: 1 }]);
      expect(await read(sale)).toMatchObject({
        saleTill: 0,
        income: 0,
        credit: 0,
        later: till === 'closed' ? { plin: 100 } : {},
      });
    },
  );

  it('refuses to mark a live sale, returned money, client credit, a foreign payment or a locked month', async () => {
    const live = await seedSale('open', { plin: 100 });
    const mark = (ticketId: string, paymentId: string) =>
      markPaymentsNeverArrived(ctx, ticketId, { paymentIds: [paymentId], actor: fixtureActor });
    await expect(mark(live.ticketId, live.paymentIds.plin)).rejects.toMatchObject({
      code: 'not_void',
    });
    await owner`DELETE FROM pos_shifts WHERE org_id=${ORG}`;
    for (const refund of ['cash', 'credit'] as const) {
      const sale = await seedSale('open', { plin: 100 });
      await voidTicket(ctx, sale.ticketId, fixtureActor, { refund });
      await expect(mark(sale.ticketId, sale.paymentIds.plin)).rejects.toMatchObject({
        code: 'money_returned',
      });
      await expect(mark(sale.ticketId, live.paymentIds.plin)).rejects.toMatchObject({
        code: 'not_found',
      });
      await owner`DELETE FROM pos_shifts WHERE org_id=${ORG}`;
    }
    const locked = await seedSale('open', { plin: 100 });
    await voidTicket(ctx, locked.ticketId, fixtureActor, { refund: 'none' });
    // The month in Lima, as the code reads it: in UTC the next one starts five hours earlier.
    await owner`INSERT INTO pos_period_locks (org_id,period)
      SELECT org_id, to_char(submitted_at at time zone 'America/Lima','YYYY-MM')
      FROM pos_tickets WHERE id=${locked.ticketId}`;
    try {
      await expect(mark(locked.ticketId, locked.paymentIds.plin)).rejects.toMatchObject({
        code: 'period_locked',
      });
    } finally {
      await owner`DELETE FROM pos_period_locks WHERE org_id=${ORG}`;
    }
  });

  it('a sale id in capitals finds the credit already returned', async () => {
    const sale = await seedSale('open', { plin: 100 });
    await voidTicket(ctx, sale.ticketId, fixtureActor, { refund: 'credit' });
    const id = sale.ticketId.toUpperCase();
    await expect(
      markPaymentsNeverArrived(ctx, id, {
        paymentIds: [sale.paymentIds.plin],
        actor: fixtureActor,
      }),
    ).rejects.toMatchObject({ code: 'money_returned' });
    expect(await neverArrivedRows(sale.ticketId)).toEqual([]);
  });

  it('a void waiting for the credit of its client does not hold the till of a marked payment', async () => {
    const sale = await seedSale('open', { plin: 60, card: 40 });
    const ready = deferred();
    const askTill = deferred();
    // What a sale paid with credit does: first the credit, then the till.
    const other = withOrgCore(independentCtx(), async (tx) => {
      await lockPosIdentityShared(tx, ORG);
      const { clientKey } = await resolveWalletIdentity(tx, ORG, client, { lock: false });
      await lockPosWalletExclusive(tx, ORG, clientKey, 'PEN');
      ready.resolve();
      await askTill.promise;
      return tx.execute(
        sql`SELECT status FROM pos_shifts WHERE id=${sale.saleShift} FOR UPDATE NOWAIT`,
      );
    });
    await ready.promise;
    const voiding = voidTicket(independentCtx(), sale.ticketId, fixtureActor, {
      refund: 'credit',
      neverArrived: [sale.paymentIds.plin],
    });
    try {
      await waitForAdvisoryWaiters(1);
      askTill.resolve();
      expect(await other).toMatchObject([{ status: 'open' }]);
      expect((await voiding).status).toBe('void');
      expect(await read(sale)).toMatchObject({ saleTill: 40, credit: 40 });
    } finally {
      askTill.resolve();
      await Promise.allSettled([other, voiding]);
    }
  });

  it('store credit always arrives: it cannot be marked, and nothing of the void is written', async () => {
    const sale = await seedCreditSale({ credit: 100 });
    await expect(
      voidTicket(ctx, sale.ticketId, fixtureActor, {
        refund: 'none',
        neverArrived: [sale.paymentIds.credit],
      }),
    ).rejects.toMatchObject({ code: 'stored_value' });
    expect(await owner`SELECT status FROM pos_tickets WHERE id=${sale.ticketId}`).toEqual([
      { status: 'submitted' },
    ]);
  });

  /** A client who had exactly the credit this sale spends. */
  async function seedCreditSale(paidWith: Record<string, number>, creditMethod = 'credit') {
    const spent = paidWith[creditMethod];
    await addLedgerEntry(ctx, { client, kind: 'topup', amount: spent, currency: 'PEN' });
    const sale = await seedSale('open', paidWith);
    await owner`INSERT INTO pos_client_ledger (org_id,party_id,crm_contact_id,kind,amount,currency,ticket_id)
      VALUES (${ORG},${client.partyId},${client.crmContactId},'redemption',${-spent},'PEN',${sale.ticketId})`;
    expect(await creditBalance(ctx, client)).toBe(0);
    return sale;
  }

  const allCredit = { credit: 100 };
  const half = { credit: 50, cash: 50 };
  // Balance = credit spent on the sale, once, plus outside money kept as credit.
  it.each([
    // [case, paid with, refund, the cash never arrived, client balance, till by method]
    ['all credit, returned', allCredit, 'cash', false, 100, { credit: 0 }],
    ['all credit, kept as credit', allCredit, 'credit', false, 100, { credit: 100 }],
    ['all credit, kept', allCredit, 'none', false, 100, { credit: 100 }],
    ['half cash, returned', half, 'cash', false, 50, { credit: 0, cash: 0 }],
    ['half cash, kept as credit', half, 'credit', false, 100, { credit: 50, cash: 50 }],
    ['half cash, kept', half, 'none', false, 50, { credit: 50, cash: 50 }],
    ['cash never arrived, rest returned', half, 'cash', true, 50, { credit: 0 }],
    ['cash never arrived, rest kept as credit', half, 'credit', true, 50, { credit: 50 }],
    ['cash never arrived, rest kept', half, 'none', true, 50, { credit: 50 }],
  ] as const)(
    'client credit spent on a sale comes back once: %s',
    async (_case, paidWith, refund, cashMissing, balance, till) => {
      const sale = await seedCreditSale(paidWith);
      await voidTicket(ctx, sale.ticketId, fixtureActor, {
        refund,
        neverArrived: cashMissing ? [sale.paymentIds.cash] : [],
      });
      expect(await creditBalance(ctx, client)).toBe(balance);
      expect((await shiftSummary(ctx, sale.saleShift)).byMethod).toEqual(till);
    },
  );

  it('client credit spent on a sale comes back once when the org gave its credit method another id', async () => {
    const method = { enabled: true, takesTendered: false, requiresCreditDecision: false };
    const methods = JSON.stringify([
      { ...method, id: 'saldo', label: 'Saldo', drawsOnCredit: true },
      // Here `credit` is a credit CARD: outside money.
      { ...method, id: 'credit', label: 'Tarjeta', drawsOnCredit: false },
    ]);
    await owner`INSERT INTO pos_settings (org_id,methods) VALUES (${ORG},${methods}::text::jsonb)`;
    const sale = await seedCreditSale({ saldo: 60, credit: 40 }, 'saldo');
    await voidTicket(ctx, sale.ticketId, fixtureActor, { refund: 'credit' });
    expect(await creditBalance(ctx, client)).toBe(100);
  });

  it('a payment moved to another method after its till closed leaves both tills', async () => {
    const sale = await seedSale('closed', { plin: 100 });
    await changePaymentMethod(ctx, sale.ticketId, sale.paymentIds.plin, {
      method: 'card',
      reason: 'wrong tender',
      actor: fixtureActor,
      canCorrectClosed: true,
    });
    await voidTicket(ctx, sale.ticketId, fixtureActor, {
      refund: 'none',
      neverArrived: [sale.paymentIds.plin],
    });
    expect(await read(sale)).toMatchObject({ saleTill: 0, nowTill: 0, income: 0 });
  });
});

describe('native client credit after a void', () => {
  const PACKAGE = '30000000-0000-4000-8000-000000000001';
  const SERVICE = '30000000-0000-4000-8000-000000000002';
  const method = { enabled: true, takesTendered: false, drawsOnCredit: false };
  const outside = [
    { ...method, id: 'cash', label: 'Cash', takesTendered: true },
    { ...method, id: 'plin', label: 'Plin' },
  ];
  const wallet = { ...method, id: 'saldo', label: 'Client credit', drawsOnCredit: true };
  const setMethods = (methods: object[]) =>
    owner`INSERT INTO pos_settings (org_id,methods) VALUES (${ORG},${JSON.stringify(methods)}::text::jsonb)
      ON CONFLICT (org_id) DO UPDATE SET methods=excluded.methods`;
  async function openTill() {
    const id = crypto.randomUUID();
    await owner`INSERT INTO pos_shifts (id,org_id,status,opened_by) VALUES (${id},${ORG},'open',${ACTOR})`;
    return id;
  }

  beforeEach(async () => {
    await owner`INSERT INTO app_modules (org_id,module_id,enabled) VALUES (${ORG},'stock',false)`;
    await owner`INSERT INTO fin_products (id,org_id,name) VALUES (${PACKAGE},${ORG},'Package'),(${SERVICE},${ORG},'Service')`;
    await owner`INSERT INTO fin_product_components (org_id,bundle_product_id,child_product_id,qty) VALUES (${ORG},${PACKAGE},${SERVICE},4)`;
  });

  interface Change {
    from: string;
    to: string | string[];
    tillClosed?: true;
    /** Written with SQL, as an older version left it: today a change with credit is refused. */
    old?: true;
  }
  interface Sale {
    paid: Record<string, number>;
    package?: true;
    /** After the sale: move the payment made with `from` to each method of `to`, in order. */
    change?: Change[];
    /** After the sale: the methods the settings now have. */
    methods?: object[];
    /** The payment, by its method at the sale, that the void marks as never arrived. */
    missing?: string;
  }

  /** Rewrites the payment, or adds the two correction rows to `till` when its own till is closed. */
  async function writeOldChange(paymentId: string, method: string, till: string | null) {
    const [payment] = await owner`SELECT * FROM pos_payments WHERE id=${paymentId}`;
    const now = new Date();
    const plan = planTenderChange(till ? 'closed' : 'open', {
      payment: payment as Parameters<typeof planTenderChange>[1]['payment'],
      method,
      reason: 'wrong method',
      actor: fixtureActor,
      now,
    });
    if (plan.kind === 'in_place')
      await owner`UPDATE pos_payments SET method=${method}, metadata=${JSON.stringify(plan.metadata)}::text::jsonb
        WHERE id=${paymentId}`;
    else
      for (const row of plan.rows)
        await owner`INSERT INTO pos_payments (org_id,ticket_id,shift_id,method,amount,paid_at,metadata)
          VALUES (${ORG},${payment.ticket_id},${till},${row.method},${row.amount},${now},${JSON.stringify(row.metadata)}::text::jsonb)`;
  }

  /** Sells for 100 to a client with 100 of credit, through the real service. */
  async function sell(sale: Sale) {
    await setMethods([...outside, wallet]);
    await owner`DELETE FROM pos_shifts WHERE org_id=${ORG}`;
    const till = await openTill();
    const start = await creditBalance(ctx, client);
    if (start !== 100)
      await addLedgerEntry(ctx, { client, kind: 'adjustment', amount: 100 - start });
    const { ticket } = await submitTicket(ctx, {
      ...client,
      actor: fixtureActor,
      paymentPolicyRevision: (await getPosSettings(ctx)).paymentPolicyRevision,
      lines: [
        {
          kind: 'service',
          finProductId: sale.package ? PACKAGE : null,
          description: 'Fixture',
          qty: 1,
          unitPrice: 100,
        },
      ],
      payments: Object.entries(sale.paid).map(([id, amount]) => ({ method: id, amount })),
    });
    const paidWith = Object.fromEntries(
      (await owner`SELECT method, id FROM pos_payments WHERE ticket_id=${ticket.id}`).map((p) => [
        p.method,
        p.id as string,
      ]),
    );
    return { ticket, till, paidWith };
  }

  /** Sells, voids, and closes the till. Everything but an `old` change goes through
   *  the real services. `credit` lists the balance before the sale, before the void
   *  and after it. `stamped: false` is a sale of an older version. */
  async function sellAndVoid(sale: Sale, refund: 'cash' | 'credit' | 'none', stamped = true) {
    const { ticket, paidWith, ...sold } = await sell(sale);
    let { till } = sold;
    if (!stamped)
      await owner`UPDATE pos_payments SET metadata = metadata - 'paidWithCredit' WHERE ticket_id=${ticket.id}`;
    if (sale.change?.some((c) => c.tillClosed)) {
      await closeShift(ctx, { counted: { cash: 0 }, actor: fixtureActor });
      till = await openTill();
    }
    for (const change of sale.change ?? [])
      for (const next of [change.to].flat())
        if (change.old)
          await writeOldChange(paidWith[change.from], next, change.tillClosed ? till : null);
        else
          await changePaymentMethod(ctx, ticket.id, paidWith[change.from], {
            method: next,
            reason: 'wrong method',
            actor: fixtureActor,
            canCorrectClosed: true,
          });
    if (sale.methods) await setMethods(sale.methods);
    const credit = [100, await creditBalance(ctx, client)];
    const state = async () => ({
      credit: await creditBalance(ctx, client),
      payments: (
        await owner`SELECT method, amount::float8 AS amount FROM pos_payments
          WHERE ticket_id=${ticket.id} ORDER BY amount DESC, method`
      ).map((p) => `${p.method} ${p.amount}`),
      grants: (
        await owner`SELECT status FROM pos_package_grants WHERE source_ticket_id=${ticket.id}`
      ).map((g) => g.status),
    });
    await voidTicket(ctx, ticket.id, fixtureActor, {
      refund,
      neverArrived: sale.missing ? [paidWith[sale.missing]] : [],
    });
    const after = await state();
    for (const again of ['cash', 'credit', 'none'] as const)
      await expect(
        voidTicket(ctx, ticket.id, fixtureActor, { refund: again }),
      ).rejects.toMatchObject({ code: 'already_void' });
    expect(await state()).toEqual(after);
    expect(after.grants).toEqual(sale.package ? ['cancelled'] : []);
    const { byMethod } = await shiftSummary(ctx, till);
    const closed = await closeShift(ctx, { counted: {}, actor: fixtureActor });
    expect(closed.expected).toEqual({ cash: 0, ...byMethod });
    return { credit: [...credit, after.credit], payments: after.payments, till: byMethod };
  }

  const cases: [string, Sale, Record<'cash' | 'credit' | 'none', object>][] = [
    [
      'paid with credit',
      { paid: { saldo: 100 } },
      {
        cash: {
          credit: [100, 0, 100],
          payments: ['saldo 100', 'saldo -100'],
          till: { saldo: 0 },
        },
        credit: {
          credit: [100, 0, 100],
          payments: ['saldo 100'],
          till: { saldo: 100 },
        },
        none: {
          credit: [100, 0, 100],
          payments: ['saldo 100'],
          till: { saldo: 100 },
        },
      },
    ],
    [
      'paid half with credit, half cash',
      { paid: { saldo: 50, cash: 50 } },
      {
        cash: {
          credit: [100, 50, 100],
          payments: ['cash 50', 'saldo 50', 'cash -50', 'saldo -50'],
          till: { cash: 0, saldo: 0 },
        },
        credit: {
          credit: [100, 50, 150],
          payments: ['cash 50', 'saldo 50'],
          till: { cash: 50, saldo: 50 },
        },
        none: {
          credit: [100, 50, 100],
          payments: ['cash 50', 'saldo 50'],
          till: { cash: 50, saldo: 50 },
        },
      },
    ],
    [
      'paid without credit',
      { paid: { cash: 60, plin: 40 } },
      {
        cash: {
          credit: [100, 100, 100],
          payments: ['cash 60', 'plin 40', 'plin -40', 'cash -60'],
          till: { cash: 0, plin: 0 },
        },
        credit: {
          credit: [100, 100, 200],
          payments: ['cash 60', 'plin 40'],
          till: { cash: 60, plin: 40 },
        },
        none: {
          credit: [100, 100, 100],
          payments: ['cash 60', 'plin 40'],
          till: { cash: 60, plin: 40 },
        },
      },
    ],
    [
      'package paid half with credit',
      { paid: { saldo: 50, cash: 50 }, package: true },
      {
        cash: { credit: [100, 50, 100], till: { cash: 0, saldo: 0 } },
        credit: { credit: [100, 50, 150], till: { cash: 50, saldo: 50 } },
        none: { credit: [100, 50, 100], till: { cash: 50, saldo: 50 } },
      },
    ],
    [
      'paid with credit, method changed to cash',
      { paid: { saldo: 100 }, change: [{ from: 'saldo', to: 'cash', old: true }] },
      {
        cash: { credit: [100, 0, 100], till: { cash: 0 } },
        credit: { credit: [100, 0, 100], till: { cash: 100 } },
        none: { credit: [100, 0, 100], till: { cash: 100 } },
      },
    ],
    [
      'paid with credit, method changed to cash after the till closed',
      {
        paid: { saldo: 100 },
        change: [{ from: 'saldo', to: 'cash', tillClosed: true, old: true }],
      },
      {
        cash: { credit: [100, 0, 100], till: { cash: 0, saldo: -100 } },
        credit: { credit: [100, 0, 100], till: { cash: 100, saldo: -100 } },
        none: { credit: [100, 0, 100], till: { cash: 100, saldo: -100 } },
      },
    ],
    [
      'paid with cash, method changed to credit',
      { paid: { cash: 100 }, change: [{ from: 'cash', to: 'saldo', old: true }] },
      {
        cash: { credit: [100, 100, 100], till: { saldo: 0 } },
        credit: { credit: [100, 100, 200], till: { saldo: 100 } },
        none: { credit: [100, 100, 100], till: { saldo: 100 } },
      },
    ],
    [
      'paid with credit, credit method removed from settings',
      { paid: { saldo: 100 }, methods: outside },
      {
        cash: { credit: [100, 0, 100], till: { saldo: 0 } },
        credit: { credit: [100, 0, 100], till: { saldo: 100 } },
        none: { credit: [100, 0, 100], till: { saldo: 100 } },
      },
    ],
    [
      'paid with Plin, which the settings then made client credit',
      { paid: { plin: 100 }, methods: [outside[0], { ...outside[1], drawsOnCredit: true }] },
      {
        cash: { credit: [100, 100, 100], till: { plin: 0 } },
        credit: { credit: [100, 100, 200], till: { plin: 100 } },
        none: { credit: [100, 100, 100], till: { plin: 100 } },
      },
    ],
    [
      'half with credit, the cash never arrived',
      { paid: { saldo: 50, cash: 50 }, missing: 'cash' },
      {
        cash: { credit: [100, 50, 100], till: { saldo: 0 } },
        credit: { credit: [100, 50, 100], till: { saldo: 50 } },
        none: { credit: [100, 50, 100], till: { saldo: 50 } },
      },
    ],
    [
      'without credit, the cash never arrived',
      { paid: { cash: 60, plin: 40 }, missing: 'cash' },
      {
        cash: { credit: [100, 100, 100], till: { plin: 0 } },
        credit: { credit: [100, 100, 140], till: { plin: 40 } },
        none: { credit: [100, 100, 100], till: { plin: 40 } },
      },
    ],
    [
      'half with credit changed to Plin, the cash never arrived',
      {
        paid: { saldo: 50, cash: 50 },
        change: [{ from: 'saldo', to: 'plin', old: true }],
        missing: 'cash',
      },
      {
        cash: { credit: [100, 50, 100], till: { plin: 0 } },
        credit: { credit: [100, 50, 100], till: { plin: 50 } },
        none: { credit: [100, 50, 100], till: { plin: 50 } },
      },
    ],
    [
      'half with credit changed to cash and marked as never arrived',
      {
        paid: { saldo: 50, plin: 50 },
        change: [{ from: 'saldo', to: 'cash', old: true }],
        missing: 'saldo',
      },
      {
        cash: { credit: [100, 50, 100], till: { plin: 0 } },
        credit: { credit: [100, 50, 150], till: { plin: 50 } },
        none: { credit: [100, 50, 100], till: { plin: 50 } },
      },
    ],
    [
      'half with a credit method since removed, marked as never arrived',
      { paid: { saldo: 50, plin: 50 }, methods: outside, missing: 'saldo' },
      {
        cash: { credit: [100, 50, 100], till: { plin: 0 } },
        credit: { credit: [100, 50, 150], till: { plin: 50 } },
        none: { credit: [100, 50, 100], till: { plin: 50 } },
      },
    ],
    [
      'half with credit changed to Plin and then to cash, the other half never arrived',
      {
        paid: { saldo: 50, cash: 50 },
        change: [{ from: 'saldo', to: ['plin', 'cash'], old: true }],
        missing: 'cash',
      },
      {
        cash: { credit: [100, 50, 100], till: { cash: 0 } },
        credit: { credit: [100, 50, 100], till: { cash: 50 } },
        none: { credit: [100, 50, 100], till: { cash: 50 } },
      },
    ],
    [
      'half with credit changed to cash and put back, the other half never arrived',
      {
        paid: { saldo: 50, plin: 50 },
        change: [{ from: 'saldo', to: ['cash', 'saldo'], old: true }],
        missing: 'plin',
      },
      {
        cash: { credit: [100, 50, 100], till: { saldo: 0 } },
        credit: { credit: [100, 50, 100], till: { saldo: 50 } },
        none: { credit: [100, 50, 100], till: { saldo: 50 } },
      },
    ],
    [
      'Plin changed to credit and put back, the credit changed to cash and marked as never arrived',
      {
        paid: { saldo: 40, plin: 30, cash: 30 },
        change: [
          { from: 'plin', to: ['saldo', 'plin'], old: true },
          { from: 'saldo', to: 'cash', old: true },
        ],
        missing: 'saldo',
      },
      {
        cash: { credit: [100, 60, 100], till: { plin: 0, cash: 0 } },
        credit: { credit: [100, 60, 160], till: { plin: 30, cash: 30 } },
        none: { credit: [100, 60, 100], till: { plin: 30, cash: 30 } },
      },
    ],
  ];
  it.each(cases)('%s: comes back once for each answer', async (_name, sale, expected) => {
    for (const stamped of [true, false]) {
      // The stamp says this payment was the clinic's own credit, so it cannot be missing.
      if (stamped && sale.missing === 'saldo') {
        await expect(sellAndVoid(sale, 'none')).rejects.toMatchObject({ code: 'stored_value' });
        expect(await creditBalance(ctx, client)).toBe(100 - sale.paid.saldo);
        continue;
      }
      expect(
        {
          cash: await sellAndVoid(sale, 'cash', stamped),
          credit: await sellAndVoid(sale, 'credit', stamped),
          none: await sellAndVoid(sale, 'none', stamped),
        },
        stamped ? 'with a stamp' : 'without a stamp',
      ).toMatchObject(expected);
    }
  });

  it('credit whose method settings then made outside money comes back once when Plin never arrived', async () => {
    const sale = {
      paid: { saldo: 50, plin: 50 },
      methods: [outside[0], { ...wallet, drawsOnCredit: false }],
      missing: 'plin',
    };
    for (const refund of ['cash', 'credit', 'none'] as const)
      expect((await sellAndVoid(sale, refund)).credit, refund).toEqual([100, 50, 100]);
  });

  it('a sale stamps the payment that spent client credit, and the stamp outlives settings', async () => {
    const { ticket, paidWith } = await sell({ paid: { saldo: 50, plin: 20, cash: 30 } });
    const stamps = async () =>
      Object.fromEntries(
        (
          await owner`SELECT id, metadata->'paidWithCredit' AS stamp FROM pos_payments
            WHERE ticket_id=${ticket.id}`
        ).map((p) => [p.id, p.stamp]),
      );
    const sold = { [paidWith.saldo]: true, [paidWith.plin]: null, [paidWith.cash]: null };
    expect(await stamps()).toEqual(sold);
    await setMethods([
      outside[0],
      { ...outside[1], drawsOnCredit: true },
      { ...wallet, drawsOnCredit: false },
    ]);
    const toCash = (paymentId: string) =>
      changePaymentMethod(ctx, ticket.id, paymentId, {
        method: 'cash',
        reason: 'wrong method',
        actor: fixtureActor,
        canCorrectClosed: true,
      });
    await expect(toCash(paidWith.saldo)).rejects.toMatchObject({ code: 'store_credit_change' });
    expect(await toCash(paidWith.plin)).toEqual({ path: 'open' });
    expect(await stamps()).toEqual(sold);
  });

  const plinIsCreditNow = [outside[0], { ...outside[1], drawsOnCredit: true }, wallet];
  it.each([
    // [case, paid with, corrected to cash after the till closed, void first, rows marked]
    ['corrected to cash', { saldo: 50, plin: 50 }, true, false, 3],
    ['corrected to cash, sale already void', { saldo: 50, plin: 50 }, true, true, 3],
    ['not corrected', { saldo: 50, plin: 50 }, false, false, 1],
    ['on a sale without credit', { plin: 100 }, false, false, 1],
  ] as const)(
    'Plin that settings then made client credit can still be missing: %s',
    async (_case, paid, corrected, voidFirst, marked) => {
      const { ticket, paidWith } = await sell({ paid });
      await closeShift(ctx, { counted: { cash: 0 }, actor: fixtureActor });
      await openTill();
      await setMethods(plinIsCreditNow);
      if (corrected)
        await changePaymentMethod(ctx, ticket.id, paidWith.plin, {
          method: 'cash',
          reason: 'wrong method',
          actor: fixtureActor,
          canCorrectClosed: true,
        });
      const voidMissing = (paymentId: string) =>
        voidTicket(ctx, ticket.id, fixtureActor, { refund: 'credit', neverArrived: [paymentId] });
      if (paidWith.saldo)
        await expect(voidMissing(paidWith.saldo)).rejects.toMatchObject({ code: 'stored_value' });
      if (voidFirst) {
        await voidTicket(ctx, ticket.id, fixtureActor, { refund: 'none' });
        await markPaymentsNeverArrived(ctx, ticket.id, {
          paymentIds: [paidWith.plin],
          actor: fixtureActor,
        });
      } else await voidMissing(paidWith.plin);
      expect(await creditBalance(ctx, client)).toBe(100);
      const marks = await owner`SELECT id, metadata->>'correctionOf' AS moved FROM pos_payments
        WHERE ticket_id=${ticket.id} AND metadata->'neverArrived' IS NOT NULL`;
      expect(marks).toHaveLength(marked);
      expect(marks.every((p) => p.id === paidWith.plin || p.moved === paidWith.plin)).toBe(true);
    },
  );

  it('client credit without a stamp still cannot be missing', async () => {
    const { ticket, paidWith } = await sell({ paid: { saldo: 50, cash: 50 } });
    await owner`UPDATE pos_payments SET metadata = metadata - 'paidWithCredit' WHERE ticket_id=${ticket.id}`;
    await expect(
      voidTicket(ctx, ticket.id, fixtureActor, {
        refund: 'credit',
        neverArrived: [paidWith.saldo],
      }),
    ).rejects.toMatchObject({ code: 'stored_value' });
  });

  it('a till below zero in a method nobody counts closes with that total', async () => {
    await setMethods(outside);
    const sale = { paid: { plin: 100 }, change: [{ from: 'plin', to: 'cash', tillClosed: true }] };
    expect((await sellAndVoid(sale as Sale, 'none')).till).toEqual({ plin: -100, cash: 100 });
    expect((await listShifts(ctx))[0]).toMatchObject({ status: 'closed', counted: { plin: -100 } });
  });

  it('a change to or from client credit is refused and leaves the balance as it was', async () => {
    for (const [from, to, balance] of [
      ['saldo', 'cash', 0],
      ['cash', 'saldo', 100],
    ] as const) {
      await expect(
        sellAndVoid({ paid: { [from]: 100 }, change: [{ from, to }] }, 'none'),
      ).rejects.toMatchObject({ code: 'store_credit_change' });
      expect(await creditBalance(ctx, client)).toBe(balance);
    }
  });
});
