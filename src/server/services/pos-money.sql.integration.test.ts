import { readFileSync } from 'node:fs';
import type postgres from 'postgres';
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
  getPosSettingsInTx,
  listPaymentsFor,
  listShiftPayments,
  shiftSummary,
  voidTicket,
} from './pos.service';
import { markPaymentsNeverArrived } from './pos/never-arrived';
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
    CREATE TABLE sched_bookings (id uuid PRIMARY KEY, org_id text NOT NULL, payment_plan_id uuid, updated_at timestamptz NOT NULL DEFAULT now());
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
    CREATE TABLE fin_settings (org_id text PRIMARY KEY, timezone text NOT NULL DEFAULT 'America/Lima');
  `);
  const periodLocksMigration = readFileSync(
    new URL('../../../supabase/migrations/20261015120000_pos_period_locks.sql', import.meta.url),
    'utf8',
  );
  await owner.unsafe(periodLocksMigration.replaceAll('public.', `"${fixtureSchema}".`));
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
  await owner`INSERT INTO sched_bookings (id,org_id) VALUES (${BOOKING},${ORG}),(${FOREIGN_BOOKING},${OTHER})`;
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

/** Two voids queued behind a held ticket row lock, released together. */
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
    await waitForRowLockWaiters(2);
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
    const period = new Date().toISOString().slice(0, 7);
    await owner`INSERT INTO pos_period_locks (org_id,period) VALUES (${ORG},${period})`;
    try {
      await expect(mark(locked.ticketId, locked.paymentIds.plin)).rejects.toMatchObject({
        code: 'period_locked',
      });
    } finally {
      await owner`DELETE FROM pos_period_locks WHERE org_id=${ORG}`;
    }
  });

  it('store credit always arrives: it cannot be marked, and nothing of the void is written', async () => {
    const sale = await seedSale('open', { credit: 100 });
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
