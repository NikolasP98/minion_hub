import { readFileSync } from 'node:fs';
import { drizzle } from 'drizzle-orm/postgres-js';
import { getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import {
  finClients,
  finInvoiceItems,
  finInvoices,
  finPayments,
  finProducts,
  finSources,
  finSyncJobs,
} from '$server/db/pg-finance-schema';
import { appModules } from '$server/db/pg-modules-schema';
import { appNotifications } from '$server/db/pg-inbox-schema';
import { testDatabaseUrl } from '$server/test-utils/test-db-url';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@minion-stack/cache', () => ({
  cached: (_k: unknown, _o: unknown, fn: () => unknown) => fn(),
  keys: { hub: () => 'k' },
  tags: { tenantDomain: () => [] },
  invalidateTags: async () => undefined,
}));
// Bare fixture: no app_ledger role and no event outbox. The trigger and the SIRE SQL are what is tested.
vi.mock('$server/db/with-org-core', () => ({
  withOrgCore: (
    scope: { db: { transaction: (fn: (tx: unknown) => Promise<unknown>) => Promise<unknown> } },
    fn: (tx: unknown) => Promise<unknown>,
  ) => scope.db.transaction(fn),
}));
vi.mock('$server/db/pg-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('$server/db/pg-client')>()),
  getCoreDb: () => drizzle(client!),
}));
vi.mock('$server/events/emit', () => ({ emitHubEvent: async () => undefined }));

import { upsertInvoicesBatch, upsertSource } from './finance.service';
import {
  claimJobForAdvance,
  commitSusiiStep,
  enqueueJob,
  getJobById,
  findResumableJobs,
  listEnabledSources,
} from './finance-sync-jobs.service';
import { insertNotifications } from './inbox/inbox.service';
import { setModuleEnabled } from './modules.service';
import { loadFinanceSettingsContributions } from '$server/modules/finance-settings.server';
import { advanceJob } from './finance-sync.service';
import { getConnector, registerConnector } from '$server/finance/connector';
import { mapSusiiSale } from '$server/finance/connectors/susii-mapper';

vi.mock('./finance-secrets', () => ({
  decryptCreds: () => ({ username: 'invented', password: 'invented' }),
}));
vi.mock('./party.service', () => ({ reconcileParties: async () => undefined }));
import { pruneChangeHistory } from './change-history-retention';
import type { CanonicalInvoice } from '$server/finance/connector';
import { deleteRepeats, report } from '../../../scripts/ops/audit-repeat-cleanup';

const databaseUrl = testDatabaseUrl();

if (process.env.REQUIRE_CRM_ACTIVITY_ROLLUP_POSTGRES && !databaseUrl) {
  throw new Error(
    'REQUIRE_CRM_ACTIVITY_ROLLUP_POSTGRES is set but SUPABASE_DB_URL is empty — the change history suite requires PostgreSQL.',
  );
}

const client = databaseUrl
  ? postgres(databaseUrl, { max: 1, prepare: false, idle_timeout: 5, connect_timeout: 10 })
  : null;
const schema = `change_history_${process.pid}_${Math.random().toString(36).slice(2)}`;
const orgA = '00000000-0000-4000-8000-00000000000a';
const orgB = '00000000-0000-4000-8000-00000000000b';
const person = '00000000-0000-4000-8000-0000000000aa';

function migrationForTestSchema(): string[] {
  const source = readFileSync(
    new URL('../../../supabase/migrations/20261217160000_org_change_history.sql', import.meta.url),
    'utf8',
  );
  return source
    .replaceAll('public.', `"${schema}".`)
    .replaceAll('set search_path = pg_catalog, public', `set search_path = pg_catalog, "${schema}"`)
    .split('--> statement-breakpoint')
    .map((statement) => statement.replace(/^(\s*--[^\n]*\n)+/u, '').trim())
    .filter(Boolean);
}

type History = {
  org_id: string;
  ref_type: string;
  ref_id: string;
  actor_id: string | null;
  op: string;
  changes: Array<{ field: string; old: unknown; new: unknown }>;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  txid: string;
  source: string;
};
const history = () =>
  client!.unsafe<History[]>(
    `select org_id, ref_type, ref_id::text, actor_id::text, op, changes, "before", "after",
            txid::text, source from doc_audit_log where source = 'row' order by occurred_at, txid`,
  );
const clearHistory = () => client!.unsafe(`delete from doc_audit_log`);

async function booking(org = orgA, status = 'pending'): Promise<string> {
  const [{ id }] = await client!.unsafe<{ id: string }[]>(
    `insert into sched_bookings (org_id, status) values ($1, $2) returning id::text`,
    [org, status],
  );
  return id;
}

describe.runIf(Boolean(databaseUrl))('org change history (spec 207 slice 1)', () => {
  beforeAll(async () => {
    await client!.unsafe(`create schema "${schema}"`);
    await client!.unsafe(`set search_path to "${schema}"`);
    // The columns the hub's writers name, as in production (pg-activity-schema.ts).
    await client!.unsafe(`create table doc_audit_log (
      id uuid primary key default gen_random_uuid(), org_id text not null, ref_type text not null,
      ref_id uuid not null, actor_id uuid, actor_name text, simulation_role_key text,
      simulation_generation uuid, op text not null default 'update',
      changes jsonb not null default '[]', occurred_at timestamptz not null default now())`);
    // Row level security as in production (supabase/qa/baseline/schema.sql).
    await client!.unsafe(`alter table doc_audit_log enable row level security`);
    await client!.unsafe(`alter table doc_audit_log force row level security`);
    await client!.unsafe(`create policy doc_audit_log_org_guc on doc_audit_log
      using (org_id = current_setting('app.current_org_id', true))
      with check (org_id = current_setting('app.current_org_id', true))`);
    await client!.unsafe(`create table sched_bookings (
      id uuid primary key default gen_random_uuid(), org_id text not null, status text,
      notes text, updated_at timestamptz not null default now())`);
    await client!.unsafe(`create table sched_booking_products (
      id uuid primary key default gen_random_uuid(), org_id text not null,
      booking_id uuid not null references sched_bookings(id) on delete cascade,
      qty numeric not null default 1, updated_at timestamptz not null default now())`);
    // The finance tables as the service names them: every Drizzle column, no other constraint
    // than the upsert targets.
    for (const table of [
      finClients,
      finInvoices,
      finInvoiceItems,
      finPayments,
      finProducts,
      finSources,
      finSyncJobs,
      appModules,
      appNotifications,
    ] as PgTable[]) {
      const { name, columns } = getTableConfig(table);
      const cols = columns.map((c) =>
        c.name === 'id'
          ? 'id uuid primary key default gen_random_uuid()'
          : `"${c.name}" ${c.getSQLType()}`,
      );
      await client!.unsafe(`create table ${name} (${cols.join(', ')})`);
    }
    await client!.unsafe(`alter table fin_invoices alter column shadowed set default false`);
    await client!.unsafe(`alter table fin_sync_jobs
      alter column created_at set default now(), alter column updated_at set default now(),
      alter column cancel_requested set default false, alter column processed set default 0`);
    await client!.unsafe(`create unique index on app_modules (org_id, module_id)`);
    await client!.unsafe(
      `create unique index on app_notifications (dedupe_key) where dedupe_key is not null`,
    );
    await client!.unsafe(`create unique index on fin_sources (org_id, provider)`);
    await client!.unsafe(
      `create unique index on fin_sync_jobs (org_id, provider) where status in ('queued', 'running')`,
    );
    await client!.unsafe(`create unique index on fin_clients (org_id, provider, provider_ref)`);
    await client!.unsafe(`create unique index on fin_invoices (org_id, provider, provider_ref)`);
    await client!.unsafe(
      `create table org_plans (org_id uuid primary key, plan_key text not null)`,
    );
    for (const statement of migrationForTestSchema()) await client!.unsafe(statement);
  }, 30_000);

  afterAll(async () => {
    if (!client) return;
    await client.unsafe(`drop schema if exists "${schema}" cascade`);
    await client.end({ timeout: 5 });
  });

  beforeEach(clearHistory);

  describe('agenda row trigger', () => {
    it('an insert, update and delete each write one row with the right images, transaction and actor', async () => {
      const id = await client!.begin(async (tx) => {
        await tx.unsafe(`select set_config('app.current_profile_id', $1, true)`, [person]);
        const [row] = await tx.unsafe<{ id: string }[]>(
          `insert into sched_bookings (org_id, status) values ($1, 'pending') returning id::text`,
          [orgA],
        );
        return row!.id;
      });
      await client!.unsafe(`update sched_bookings set status = 'cancelled' where id = $1`, [id]);
      await client!.unsafe(`delete from sched_bookings where id = $1`, [id]);

      const [created, updated, deleted] = await history();
      expect(created).toMatchObject({
        org_id: orgA,
        ref_type: 'sched_bookings',
        ref_id: id,
        actor_id: person,
        op: 'create',
        before: null,
        after: { id, org_id: orgA, status: 'pending', notes: null },
        changes: [],
        source: 'row',
      });
      expect(created!.after).not.toHaveProperty('updated_at');
      expect(updated).toMatchObject({
        op: 'update',
        actor_id: null,
        before: { status: 'pending' },
        after: { status: 'cancelled' },
        changes: [{ field: 'status', label: null, old: 'pending', new: 'cancelled' }],
      });
      expect(deleted).toMatchObject({ op: 'delete', before: { status: 'cancelled' }, after: null });
      expect(new Set([created!.txid, updated!.txid, deleted!.txid]).size).toBe(3);
    });

    it('a no-op update and an update of only updated_at write nothing', async () => {
      const id = await booking();
      await clearHistory();
      await client!.unsafe(`update sched_bookings set status = status where id = $1`, [id]);
      await client!.unsafe(
        `update sched_bookings set updated_at = now() + interval '1 hour' where id = $1`,
        [id],
      );
      expect(await history()).toEqual([]);
    });

    it('a write with no org session is recorded in the row org, never in another org', async () => {
      await client!.begin(async (tx) => {
        await tx.unsafe(`select set_config('app.current_org_id', $1, true)`, [orgA]);
        await tx.unsafe(`insert into sched_bookings (org_id, status) values ($1, 'pending')`, [
          orgB,
        ]);
      });
      await booking(orgB);
      const rows = await history();
      expect(rows.map((r) => r.org_id)).toEqual([orgB, orgB]);
      expect(rows.every((r) => r.actor_id === null)).toBe(true);
    });

    it('one transaction over a booking and its products is one change (shared txid), cascades included', async () => {
      const id = await booking();
      await client!.begin(async (tx) => {
        await tx.unsafe(`update sched_bookings set notes = 'x' where id = $1`, [id]);
        await tx.unsafe(`insert into sched_booking_products (org_id, booking_id) values ($1, $2)`, [
          orgA,
          id,
        ]);
      });
      await client!.unsafe(`delete from sched_bookings where id = $1`, [id]);
      const changes = new Map<string, string[]>();
      for (const r of (await history()).slice(1)) {
        changes.set(r.txid, [...(changes.get(r.txid) ?? []), `${r.ref_type}:${r.op}`].sort());
      }
      expect([...changes.values()]).toEqual([
        ['sched_booking_products:create', 'sched_bookings:update'],
        ['sched_booking_products:delete', 'sched_bookings:delete'],
      ]);
    });

    it('a malformed profile setting records "system" instead of failing the booking write', async () => {
      await client!.begin(async (tx) => {
        await tx.unsafe(`select set_config('app.current_profile_id', 'not-a-uuid', true)`);
        await tx.unsafe(`insert into sched_bookings (org_id) values ($1)`, [orgA]);
      });
      expect((await history()).map((r) => r.actor_id)).toEqual([null]);
    });
  });

  describe('SUNAT SIRE overlay', () => {
    const sire = (record: Record<string, unknown>): CanonicalInvoice =>
      ({
        provider: 'sunat-sire',
        providerRef: 'sire-F001-1',
        documentId: 'F001-1',
        metadata: record,
        items: [],
        payments: [],
        client: null,
      }) as unknown as CanonicalInvoice;
    const ctx = () => ({ db: drizzle(client!) as never, tenantId: orgA });
    const auditRows = () =>
      client!.unsafe<{ changes: Array<{ old: unknown; new: unknown }> }[]>(
        `select changes from doc_audit_log where ref_type = 'fin_invoice' order by occurred_at`,
      );
    const syncedAt = async () =>
      (
        await client!.unsafe<{ s: string | null }[]>(
          `select synced_at::text as s from fin_invoices`,
        )
      )[0]!.s;

    it('logs and updates only an invoice whose SUNAT data changed; a repeat run touches nothing', async () => {
      await client!.unsafe(`delete from fin_invoices`);
      await client!.unsafe(
        `insert into fin_invoices (org_id, provider, provider_ref, document_id, metadata)
         values ($1, 'susii', 'susii-1', 'F001-1', '{}')`,
        [orgA],
      );
      await upsertInvoicesBatch(ctx(), [sire({ estado: 'aceptado' })]);
      expect(await auditRows()).toHaveLength(1);
      const first = await syncedAt();
      expect(first).not.toBeNull();

      await upsertInvoicesBatch(ctx(), [sire({ estado: 'aceptado' })]);
      expect(await auditRows()).toHaveLength(1);
      expect(await syncedAt()).toBe(first);

      await upsertInvoicesBatch(ctx(), [sire({ estado: 'anulado' })]);
      const rows = await auditRows();
      expect(rows).toHaveLength(2);
      expect(rows[1]!.changes[0]).toMatchObject({ old: 'sire-F001-1', new: 'sire-F001-1' });
    });
  });

  describe('SUSII re-sync', () => {
    const susii = (total: number): CanonicalInvoice =>
      ({
        provider: 'susii',
        providerRef: 'susii-77',
        number: 'B001-77',
        documentId: 'B001-77',
        issuedAt: '2026-12-01T00:00:00Z',
        total,
        metadata: {},
        items: [],
        payments: [],
        client: null,
      }) as unknown as CanonicalInvoice;
    const ctx = () => ({ db: drizzle(client!) as never, tenantId: orgA });
    const audit = () =>
      client!.unsafe<
        { op: string; changes: Array<{ field: string; old: unknown; new: unknown }> }[]
      >(
        `select op, changes from doc_audit_log where ref_type = 'fin_invoice' order by occurred_at`,
      );

    it('logs an update only when the total changed, with the real old total', async () => {
      await upsertInvoicesBatch(ctx(), [susii(118)]);
      await upsertInvoicesBatch(ctx(), [susii(118)]);
      expect((await audit()).map((r) => r.op)).toEqual(['create']);

      await upsertInvoicesBatch(ctx(), [susii(120)]);
      const rows = await audit();
      expect(rows.map((r) => r.op)).toEqual(['create', 'update']);
      expect(rows[1]!.changes).toEqual([{ field: 'total', label: 'Total', old: 118, new: 120 }]);
    });
  });

  describe('safe invoice import', () => {
    const owner = '00000000-0000-4000-8000-00000000000c';
    const ctx = () => ({ db: drizzle(client!) as never, tenantId: owner });
    const customer = { id: 'customer-test', name: 'Original', document_number: '12345678' };
    const susii = (overrides: Record<string, unknown> = {}) =>
      mapSusiiSale({
        id: 'sale-test',
        number: '17',
        document_set: [{ document_name: 'BX01-17' }],
        client: customer,
        items: [{ id: 1, code: 'test', price: 10, quantity: 1 }],
        payments: [{ id: 1, amount: 10 }],
        ...overrides,
      });
    const sire: CanonicalInvoice = {
      ...susii(),
      provider: 'sunat-sire',
      providerRef: 'sire-test',
      items: [],
      payments: [],
      client: null,
      metadata: { state: 'valid' },
    };

    beforeEach(async () => {
      for (const table of [
        'fin_invoice_items',
        'fin_payments',
        'fin_invoices',
        'fin_clients',
        'fin_sync_jobs',
        'fin_sources',
        'app_modules',
        'app_notifications',
      ]) {
        await client!.unsafe(`delete from ${table} where org_id = $1`, [owner]);
      }
      await client!`insert into app_modules (org_id, module_id, enabled)
        values (${owner}, 'susii', true)`;
    });

    it.each([false, true])(
      'keeps one visible invoice with detail when both providers overlap (SUNAT first: %s)',
      async (sunatFirst) => {
        const applicationName = `${schema}_peer`;
        const peer = postgres(databaseUrl!, {
          max: 1,
          prepare: false,
          connection: { search_path: schema, application_name: applicationName },
        });
        const writer = postgres(databaseUrl!, {
          max: 1,
          prepare: false,
          connection: { search_path: schema },
        });
        let ready!: () => void;
        let release!: () => void;
        const wrote = new Promise<void>((resolve) => {
          ready = resolve;
        });
        const barrier = new Promise<void>((resolve) => {
          release = resolve;
        });
        const first = drizzle(writer).transaction(async (tx) => {
          const db = { transaction: (fn: (value: unknown) => Promise<unknown>) => fn(tx) };
          await upsertInvoicesBatch({ db: db as never, tenantId: owner }, [
            sunatFirst ? sire : susii(),
          ]);
          ready();
          await barrier;
        });
        let second: Promise<void> | undefined;
        try {
          await Promise.race([wrote, first]);
          let finished = false;
          second = upsertInvoicesBatch({ db: drizzle(peer) as never, tenantId: owner }, [
            sunatFirst ? susii() : sire,
          ]).finally(() => {
            finished = true;
          });
          void second.catch(() => {});
          let waiting = false;
          for (let attempt = 0; attempt < 100 && !finished && !waiting; attempt++) {
            const [state] =
              await client!`select wait_event from pg_stat_activity where application_name = ${applicationName}`;
            waiting = state?.wait_event === 'advisory';
            if (!waiting && !finished) await new Promise((resolve) => setTimeout(resolve, 20));
          }
          expect(
            finished || waiting,
            'second writer reached PostgreSQL while the first held its transaction',
          ).toBe(true);
        } finally {
          release();
          try {
            await Promise.all([first, second]);
          } finally {
            await Promise.all([writer.end({ timeout: 1 }), peer.end({ timeout: 1 })]);
          }
        }
        const [result] = await client!`select count(*)::int as invoices,
        (select count(*)::int from fin_invoice_items where org_id = ${owner}) as items,
        (select count(*)::int from fin_payments where org_id = ${owner}) as payments
        from fin_invoices where org_id = ${owner} and not shadowed`;
        expect(result).toEqual({ invoices: 1, items: 1, payments: 1 });
      },
      15_000,
    );

    it('retains the SUNAT overlay when a Susii page is replayed', async () => {
      await upsertInvoicesBatch(ctx(), [susii()]);
      await upsertInvoicesBatch(ctx(), [sire]);
      await upsertInvoicesBatch(ctx(), [susii()]);
      const [invoice] =
        await client!`select metadata -> 'sourceOverlays' -> 'sunat-sire' ->> 'providerRef' as ref
        from fin_invoices where org_id = ${owner} and provider = 'susii'`;
      expect(invoice?.ref).toBe('sire-test');
    });

    it('drops the SUNAT overlay when the Susii document number changes', async () => {
      await upsertInvoicesBatch(ctx(), [susii()]);
      await upsertInvoicesBatch(ctx(), [sire]);
      await upsertInvoicesBatch(ctx(), [susii({ document_set: [{ document_name: 'BX01-18' }] })]);
      const [invoice] =
        await client!`select document_id, metadata -> 'sourceOverlays' -> 'sunat-sire' as overlay
        from fin_invoices where org_id = ${owner} and provider = 'susii'`;
      expect(invoice).toEqual({ document_id: 'BX01-18', overlay: null });
    });

    it.each([false, true])(
      'refreshes both sales for one customer across two pages (legacy invoices: %s)',
      async (legacy) => {
        for (const id of ['sale-a', 'sale-b']) {
          await upsertInvoicesBatch(ctx(), [
            susii({ id, client: { ...customer, document_number: '00000000' } }),
          ]);
        }
        if (legacy) {
          await client!`update fin_invoices set metadata = '{}' where org_id = ${owner}`;
        }
        // Each page advances the shared customer row before the next page is saved.
        for (const id of ['sale-a', 'sale-b']) {
          await upsertInvoicesBatch(ctx(), [
            susii({ id, client: { ...customer, name: 'Updated name' } }),
          ]);
        }
        const invoices =
          await client!`select provider_ref, client_name, client_doc_number from fin_invoices
          where org_id = ${owner} order by provider_ref`;
        expect(invoices).toEqual([
          { provider_ref: 'sale-a', client_name: 'Updated name', client_doc_number: '12345678' },
          { provider_ref: 'sale-b', client_name: 'Updated name', client_doc_number: '12345678' },
        ]);
      },
    );

    it('keeps an invoice manually reassigned to a different customer', async () => {
      await upsertInvoicesBatch(ctx(), [
        susii(),
        susii({ id: 'other-sale', client: { ...customer, id: 'other-customer' } }),
      ]);
      // Equal names and documents alone cannot identify who the invoice was assigned to.
      const [other] =
        await client!`select id from fin_clients where org_id = ${owner} and provider_ref = 'other-customer'`;
      await client!`update fin_invoices set client_id = ${other!.id} where org_id = ${owner} and provider_ref = 'sale-test'`;
      const refreshed = susii({
        client: { ...customer, name: 'Source name', document_number: '87654321' },
      });
      for (const _ of [1, 2]) await upsertInvoicesBatch(ctx(), [refreshed]);
      const [invoice] =
        await client!`select client_id, client_name, client_doc_number from fin_invoices
        where org_id = ${owner} and provider_ref = 'sale-test'`;
      expect(invoice).toEqual({
        client_id: other!.id,
        client_name: 'Original',
        client_doc_number: '12345678',
      });
    });

    it('refreshes invoice-only customer edits on a legacy invoice', async () => {
      await upsertInvoicesBatch(ctx(), [susii()]);
      await client!`update fin_invoices set metadata = '{}', client_name = 'Old edit',
        client_doc_number = '98765432' where org_id = ${owner}`;
      await upsertInvoicesBatch(ctx(), [susii({ client: { ...customer, name: 'Updated name' } })]);
      const [invoice] =
        await client!`select client_name, client_doc_number from fin_invoices where org_id = ${owner}`;
      expect(invoice).toEqual({ client_name: 'Updated name', client_doc_number: '12345678' });
    });

    it.each([false, true])(
      'preserves curated customer and invoice fields (legacy invoice: %s)',
      async (legacy) => {
        await upsertInvoicesBatch(ctx(), [
          susii({ client: { ...customer, document_number: '00000000' } }),
        ]);
        if (legacy) {
          await client!`update fin_invoices set metadata = '{"number":"17"}' where org_id = ${owner}`;
        }
        await client!`update fin_clients set name = 'Curated', doc_number = '98765432' where org_id = ${owner}`;
        await client!`update fin_invoices set number = 'local-17', client_name = 'Curated', client_doc_number = '98765432'
        where org_id = ${owner}`;
        await upsertInvoicesBatch(ctx(), [
          susii({ number: '18', total: 11, client: { ...customer, name: 'Changed' } }),
        ]);
        const [invoice] =
          await client!`select number, client_name, client_doc_number, total from fin_invoices where org_id = ${owner}`;
        const [person] =
          await client!`select name, doc_number from fin_clients where org_id = ${owner}`;
        expect(invoice).toMatchObject({
          number: 'local-17',
          client_name: 'Curated',
          client_doc_number: '98765432',
          total: '11',
        });
        expect(person).toMatchObject({ name: 'Curated', doc_number: '98765432' });
      },
    );

    const connection = (businessId: number) => ({
      config: { businessId },
      secretRefs: { ciphertext: 'fixture', iv: 'fixture' },
      enabled: true,
    });

    it('refuses a fetched page when its job was cancelled before commit', async () => {
      await upsertSource(ctx(), 'susii', connection(1));
      const job = await enqueueJob(ctx(), 'susii');
      const connector = getConnector('susii')!;
      registerConnector({
        ...connector,
        count: undefined,
        async *pullPages() {
          await client!`update fin_sync_jobs set status = 'cancelled' where id = ${job.id}`;
          yield { invoices: [susii()], cursor: null };
        },
      });
      try {
        await advanceJob(ctx(), job.id, { budgetMs: 10_000 });
      } finally {
        registerConnector(connector);
      }
      const [state] =
        await client!`select status, processed from fin_sync_jobs where id = ${job.id}`;
      expect(state).toEqual({ status: 'cancelled', processed: 0 });
      expect(await client!`select id from fin_invoices where org_id = ${owner}`).toHaveLength(0);
    });

    const pageTwo = 'https://susii.example/v1/sales/sales/?business=1&page=2';
    const watermark = '2026-11-30T00:00:00.000Z';
    const sinceDate = '2026-11-29T23:55:00.000Z';

    async function enableSusiiWithWatermark() {
      await upsertSource(ctx(), 'susii', connection(1));
      await client!`update fin_sources set watermark = ${watermark} where org_id = ${owner}`;
    }

    const sourceState = async () => {
      const [source] =
        await client!`select watermark, last_status from fin_sources where org_id = ${owner} and provider = 'susii'`;
      return source;
    };

    it('restarts from the old date limit after two failures at the same page address', async () => {
      await enableSusiiWithWatermark();
      const connector = getConnector('susii')!;
      const requested: Array<[string | null | undefined, string | undefined]> = [];
      registerConnector({
        ...connector,
        count: async () => 2,
        async *pullPages({ cursor, since }) {
          requested.push([cursor, since]);
          if (requested.length === 1) yield { invoices: [susii()], cursor: pageTwo };
          if (requested.length <= 2) throw new Error('Page unavailable');
          yield { invoices: [susii(), susii({ id: 'sale-two' })], cursor: null };
        },
      });
      try {
        for (const _ of [1, 2]) {
          const job = await enqueueJob(ctx(), 'susii');
          await advanceJob(ctx(), job.id, { budgetMs: 10_000 });
          expect(await getJobById(ctx(), job.id)).toMatchObject({
            status: 'failed',
            pageCursor: pageTwo,
            processed: 1,
          });
          expect(await sourceState()).toEqual({ watermark, last_status: 'failed' });
        }
        const third = await enqueueJob(ctx(), 'susii');
        expect(third).toMatchObject({
          pageCursor: null,
          processed: 0,
          total: null,
          startedAt: null,
        });
        await advanceJob(ctx(), third.id, { budgetMs: 10_000 });
        expect(await getJobById(ctx(), third.id)).toMatchObject({
          status: 'succeeded',
          processed: 2,
        });
        expect(requested).toEqual([
          [null, sinceDate],
          [pageTwo, sinceDate],
          [null, sinceDate],
        ]);
        expect(await client!`select id from fin_invoices where org_id = ${owner}`).toHaveLength(2);
      } finally {
        registerConnector(connector);
      }
    });

    it('saves page one and completes a failed import by fetching page two on the next job', async () => {
      await enableSusiiWithWatermark();
      const first = await enqueueJob(ctx(), 'susii');
      const connector = getConnector('susii')!;
      let checkpoint: Awaited<ReturnType<typeof getJobById>> = null;
      const requested: Array<[string | null | undefined, string | undefined]> = [];
      const count = vi.fn(async () => 2);
      registerConnector({
        ...connector,
        count,
        async *pullPages({ cursor, since }) {
          requested.push([cursor, since]);
          if (!cursor) {
            yield { invoices: [susii()], cursor: pageTwo };
            checkpoint = await getJobById(ctx(), first.id);
            throw new Error('Page unavailable');
          }
          yield { invoices: [susii({ id: 'sale-two' })], cursor: null };
        },
      });
      try {
        await advanceJob(ctx(), first.id, { budgetMs: 10_000 });
        const failed = await getJobById(ctx(), first.id);
        expect(failed).toMatchObject({
          status: 'failed',
          pageCursor: pageTwo,
          processed: 1,
          total: 2,
        });
        expect(checkpoint).toMatchObject({
          status: 'running',
          pageCursor: pageTwo,
          processed: 1,
          total: 2,
        });
        expect(failed?.startedAt).toBeInstanceOf(Date);
        expect(await sourceState()).toEqual({ watermark, last_status: 'failed' });
        expect(
          await client!`select provider_ref from fin_invoices where org_id = ${owner}`,
        ).toEqual([{ provider_ref: 'sale-test' }]);

        const resumed = await enqueueJob(ctx(), 'susii');
        expect(resumed.id).not.toBe(first.id);
        await advanceJob(ctx(), resumed.id, { budgetMs: 10_000 });
        expect(await getJobById(ctx(), resumed.id)).toMatchObject({
          status: 'succeeded',
          pageCursor: null,
          processed: 2,
          total: 2,
          startedAt: failed!.startedAt,
        });
        expect(
          await commitSusiiStep(ctx(), checkpoint!, {
            page: { invoices: [susii({ id: 'outdated-sale' })], cursor: null },
            total: 3,
            productMap: new Map(),
            watermark,
          }),
        ).toBeNull();
        expect(await getJobById(ctx(), first.id)).toEqual(failed);
        expect(await sourceState()).toEqual({
          watermark: failed!.startedAt!.toISOString(),
          last_status: 'success',
        });
        expect(requested).toEqual([
          [null, sinceDate],
          [pageTwo, sinceDate],
        ]);
        expect(count).toHaveBeenCalledTimes(1);
        expect(
          await client!`select provider_ref from fin_invoices where org_id = ${owner}
          order by provider_ref`,
        ).toEqual([{ provider_ref: 'sale-test' }, { provider_ref: 'sale-two' }]);
      } finally {
        registerConnector(connector);
      }
    });

    it('rejects an outdated worker at the saved page without changing progress or invoices', async () => {
      await enableSusiiWithWatermark();
      const job = await enqueueJob(ctx(), 'susii');
      expect(await claimJobForAdvance(ctx(), job.id)).not.toBeNull();
      await client!`update fin_sync_jobs set page_cursor = ${pageTwo}, processed = 1, total = 2,
        heartbeat_at = now() - interval '10 minutes' where id = ${job.id}`;
      const outdated = (await getJobById(ctx(), job.id))!;
      const current = (await claimJobForAdvance(ctx(), job.id))!;
      expect(current.pageCursor).toBe(outdated.pageCursor);
      expect(current.heartbeatAt).not.toEqual(outdated.heartbeatAt);
      const step = {
        page: { invoices: [susii()], cursor: null },
        total: 2,
        productMap: new Map<string, string>(),
        watermark: current.startedAt!.toISOString(),
      };
      expect(await commitSusiiStep(ctx(), outdated, step)).toBeNull();
      expect(await commitSusiiStep(ctx(), { ...current, pageCursor: null }, step)).toBeNull();
      expect(await getJobById(ctx(), job.id)).toEqual(current);
      expect(await sourceState()).toMatchObject({ watermark });
      expect(await client!`select id from fin_invoices where org_id = ${owner}`).toHaveLength(0);
    });

    it.each(['susii', 'finances'])(
      'withdraws Susii and fences a fetched page when %s is turned off',
      async (moduleId) => {
        await upsertSource(ctx(), 'susii', connection(1));
        const job = await enqueueJob(ctx(), 'susii');
        const running = (await claimJobForAdvance(ctx(), job.id))!;
        await upsertInvoicesBatch(ctx(), [susii()]);
        await client!`insert into app_notifications (org_id, kind, subject_id)
          values (${owner}, 'finance.sync_failed', 'susii'), (${owner}, 'finance.sync_failed', 'sunat-sire')`;
        expect(await loadFinanceSettingsContributions(ctx())).toEqual([
          {
            id: 'susii',
            connection: expect.objectContaining({ hasCredentials: true, businessId: 1 }),
          },
        ]);

        await setModuleEnabled(ctx(), moduleId, false);

        expect(await loadFinanceSettingsContributions(ctx())).toEqual([]);
        expect(await getJobById(ctx(), job.id)).toMatchObject({
          status: 'cancelled',
          processed: 0,
        });
        expect(
          await commitSusiiStep(ctx(), running, {
            page: { invoices: [susii({ id: 'unsaved' })], cursor: null },
            watermark: '2026-12-30T00:00:00.000Z',
            total: 1,
            productMap: new Map(),
          }),
        ).toBeNull();
        await expect(enqueueJob(ctx(), 'susii')).rejects.toMatchObject({ status: 404 });
        expect(
          await insertNotifications(ctx(), [
            {
              scope: 'role',
              orgId: owner,
              capability: 'finance:manage',
              kind: 'finance.sync_failed',
              severity: 'critical',
              title: 'Synthetic failure drafted before switch-off',
              subjectType: 'fin_source',
              subjectId: 'susii',
              dedupeKey: 'stale-susii-notice',
            },
          ]),
        ).toBe(0);

        expect(
          await client!`select provider_ref, shadowed from fin_invoices where org_id = ${owner}`,
        ).toEqual([{ provider_ref: 'sale-test', shadowed: false }]);
        expect(
          await client!`select subject_id, (resolved_at is not null) as resolved
          from app_notifications where org_id = ${owner} order by subject_id`,
        ).toEqual([
          { subject_id: 'sunat-sire', resolved: false },
          { subject_id: 'susii', resolved: true },
        ]);
      },
    );

    it('keeps the SUNAT-only organization working and selects follow-up by oldest activity', async () => {
      const sunatOrg = '00000000-0000-4000-8000-00000000000d';
      const sunatCtx = { ...ctx(), tenantId: sunatOrg };
      await upsertSource(ctx(), 'susii', connection(1));
      await upsertSource(sunatCtx, 'sunat-sire', connection(2));
      // Represent a legacy enabled Susii source with no opt-in at all.
      await client!`insert into fin_sources (org_id, provider, enabled)
        values (${sunatOrg}, 'susii', true)`;
      expect(await loadFinanceSettingsContributions(sunatCtx)).toEqual([]);
      expect(await listEnabledSources()).toEqual(
        expect.arrayContaining([
          { orgId: owner, provider: 'susii' },
          { orgId: sunatOrg, provider: 'sunat-sire' },
        ]),
      );
      expect(await listEnabledSources()).not.toContainEqual({ orgId: sunatOrg, provider: 'susii' });
      const recentlyActive = await enqueueJob(ctx(), 'susii');
      const oldest = await enqueueJob(sunatCtx, 'sunat-sire');
      await client!`update fin_sync_jobs set created_at = now() - interval '1 day',
        heartbeat_at = now() - interval '6 minutes', status = 'running' where id = ${recentlyActive.id}`;
      await client!`update fin_sync_jobs set created_at = now() - interval '10 minutes' where id = ${oldest.id}`;
      await client!`insert into fin_sync_jobs (org_id, provider, status, created_at)
        values (${sunatOrg}, 'susii', 'queued', now() - interval '2 days')`;
      expect((await findResumableJobs(2)).map((job) => job.jobId)).toEqual([
        oldest.id,
        recentlyActive.id,
      ]);
      await upsertInvoicesBatch(sunatCtx, [sire]);
      expect(
        await client!`select provider, shadowed from fin_invoices where org_id = ${sunatOrg}`,
      ).toEqual([{ provider: 'sunat-sire', shadowed: false }]);
    });

    it('continues a failed Susii cursor only until the source changes business', async () => {
      const started = new Date('2026-12-01T00:00:00Z');
      const cursor = 'https://susii.example/v1/sales/sales/?business=1&page=2';
      await upsertSource(ctx(), 'susii', connection(1));
      const first = await enqueueJob(ctx(), 'susii');
      await client!`update fin_sources set watermark = '2026-11-30T00:00:00Z' where org_id = ${owner}`;
      await client!`update fin_sync_jobs set status = 'failed', page_cursor = ${cursor},
        processed = 1, started_at = ${started.toISOString()} where id = ${first.id}`;
      const resumed = await enqueueJob(ctx(), 'susii');
      expect(resumed).toMatchObject({ pageCursor: cursor, processed: 1, startedAt: started });
      await upsertSource(ctx(), 'susii', connection(2));
      const next = await enqueueJob(ctx(), 'susii');
      expect(next.id).not.toBe(resumed.id);
      expect(next).toMatchObject({ pageCursor: null, processed: 0, startedAt: null });
      const [source] = await client!`select watermark from fin_sources where org_id = ${owner}`;
      expect(source?.watermark).toBeNull();
    });
  });

  describe('connector audit repeat cleanup (Noise 3)', () => {
    const log = (
      actor: string,
      ref: string,
      change: Record<string, unknown>[],
      opts: { op?: string; actorId?: string; org?: string; daysAgo?: number } = {},
    ) =>
      client!.unsafe(
        `insert into doc_audit_log (org_id, ref_type, ref_id, actor_id, actor_name, op, changes, occurred_at)
         values ($1, 'fin_invoice', $2, $3, $4, $5, $6::jsonb,
                 clock_timestamp() - make_interval(days => $7))`,
        [
          opts.org ?? orgA,
          ref,
          opts.actorId ?? null,
          actor,
          opts.op ?? 'update',
          JSON.stringify(change),
          opts.daysAgo ?? 30,
        ],
      );
    const sire = (value: string) => [
      { field: 'sourceOverlays.sunat-sire', label: 'SUNAT SIRE source', old: null, new: value },
    ];
    const total = (value: number, old: number | null = null) => [
      { field: 'total', label: 'Total', old, new: value },
    ];
    const x = '00000000-0000-4000-8000-0000000000f1';
    const y = '00000000-0000-4000-8000-0000000000f2';

    // The deploy cutoff (--before): rows at or after it are never read or deleted.
    const before = new Date(Date.now() - 86_400_000).toISOString();

    it('deletes only rows whose value equals the one before, keeps every change, and a second run deletes 0', async () => {
      for (const v of ['A', 'A', 'A', 'B', 'B', 'A']) await log('connector:sunat-sire', x, sire(v));
      // After the cutoff (a real restore once the fix is live): same value, kept.
      await log('connector:sunat-sire', x, sire('A'), { daysAgo: 0 });
      await log('connector:sunat-sire', x, sire('A'), { org: orgB }); // other org: its own first row
      await log('connector:sunat-sire', x, sire('A'), { actorId: person }); // a person: never touched
      await log('connector:susii', y, [], { op: 'create' });
      for (const t of [100, 100, 100, 120]) await log('connector:susii', y, total(t));
      await log('connector:sunat-sire', y, total(120)); // another connector: its own first row
      await log('connector:susii', y, total(120, 100)); // real old value: not the repeat shape
      await log('connector:susii', y, [...total(120), ...total(120)]); // two changes: not the shape

      const plan = await report(client!, before);
      expect(plan.rows).toBe(5);
      expect(plan.bytes).toBeGreaterThan(0);
      expect(plan.classes.map((c) => [c.actor_name, c.rows])).toEqual([
        ['connector:sunat-sire', 3],
        ['connector:susii', 2],
      ]);
      expect(await deleteRepeats(client!, before, 2)).toBe(5);

      const left = await client!.unsafe<{ v: string }[]>(
        `select changes -> 0 ->> 'new' as v
           from doc_audit_log where op = 'update' and actor_id is null
          order by occurred_at, id`,
      );
      expect(left.map((r) => r.v)).toEqual([
        ...['A', 'B', 'A', 'A', '100', '120', '120', '120', '120'],
        'A',
      ]);
      expect((await report(client!, before)).rows).toBe(0);
      expect(await deleteRepeats(client!, before)).toBe(0);
    });
  });

  describe('row level security', () => {
    // Cluster-wide name, unique per run; dropped in finally.
    const role = `${schema}_ledger`;

    it('an org B session sees none of org A history, the app role cannot delete, and a function owner that cannot bypass RLS fails the migration', async () => {
      await booking(orgA);
      await client!.unsafe(`create role "${role}" nologin noinherit nobypassrls`);
      try {
        await client!.unsafe(`grant usage on schema "${schema}" to "${role}"`);
        // app_ledger's grant in production: select and insert only.
        await client!.unsafe(`grant select, insert on doc_audit_log to "${role}"`);
        const as = <T>(org: string, statement: string) =>
          client!.begin(async (tx) => {
            await tx.unsafe(`set local role "${role}"`);
            await tx.unsafe(`select set_config('app.current_org_id', $1, true)`, [org]);
            return tx.unsafe<T[]>(statement);
          });
        const count = `select count(*)::int as n from doc_audit_log`;
        expect((await as<{ n: number }>(orgB, count))[0]!.n).toBe(0);
        expect((await as<{ n: number }>(orgA, count))[0]!.n).toBe(1);
        await expect(as(orgA, `delete from doc_audit_log`)).rejects.toThrow(/permission denied/);

        await client!.unsafe(`alter function org_change_history_capture() owner to "${role}"`);
        await expect(
          (async () => {
            for (const statement of migrationForTestSchema()) await client!.unsafe(statement);
          })(),
        ).rejects.toThrow(/cannot bypass row level security/);
      } finally {
        await client!.unsafe(`alter function org_change_history_capture() owner to current_user`);
        await client!.unsafe(`drop owned by "${role}"`);
        await client!.unsafe(`drop role "${role}"`);
      }
    });
  });

  describe('retention: two years for every plan (Reglamento 29733 art. 46.3)', () => {
    const age = (days: number) =>
      client!.unsafe(
        `update doc_audit_log set occurred_at = now() - make_interval(days => $1) where id = (
           select id from doc_audit_log where occurred_at > now() - interval '1 hour' limit 1)`,
        [days],
      );
    const db = () => drizzle(client!);

    it('keeps trigger rows inside two years whatever the plan window, deletes older ones, keeps app rows, and is idempotent', async () => {
      await client!.unsafe(`delete from org_plans`);
      await client!.unsafe(`insert into org_plans values ($1, 'premium')`, [orgA]);
      await booking(orgA);
      await age(31); // past the premium screen window: still stored
      await booking(orgA);
      await age(800); // past two years: deleted
      await booking(orgB);
      await age(8); // past the base screen window: still stored
      await booking(orgB);
      await age(720); // just under two years: still stored
      await booking(orgB);
      await age(740); // past two years: deleted
      await client!.unsafe(
        `insert into doc_audit_log (org_id, ref_type, ref_id, occurred_at)
         values ($1, 'sched_booking', gen_random_uuid(), now() - interval '900 days')`,
        [orgB],
      );

      const dry = await pruneChangeHistory(db(), { apply: false });
      expect(dry).toMatchObject({ applied: false, rows: 2 });
      expect(dry.bytes).toBeGreaterThan(0);
      const counted = await client!.unsafe(`select count(*)::int as n from doc_audit_log`);
      expect(counted[0]!.n).toBe(6);

      expect(await pruneChangeHistory(db(), { apply: true, batchSize: 1 })).toMatchObject({
        applied: true,
        rows: 2,
      });
      const left = await client!.unsafe<{ org_id: string; source: string; days: number }[]>(
        `select org_id, source, extract(day from now() - occurred_at)::int as days
           from doc_audit_log order by org_id, days`,
      );
      expect(left).toEqual([
        { org_id: orgA, source: 'row', days: 31 },
        { org_id: orgB, source: 'row', days: 8 },
        { org_id: orgB, source: 'row', days: 720 },
        { org_id: orgB, source: 'app', days: 900 },
      ]);
      expect(await pruneChangeHistory(db(), { apply: true })).toMatchObject({ rows: 0 });
    });
  });
});
