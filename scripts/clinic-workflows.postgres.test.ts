import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import * as pgSchema from '@minion-stack/db/pg';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createWorkflow,
  loadClinicWorkflows,
  mayPrintClinicWorkflow,
  runWorkflow,
} from '../src/server/services/clinic-workflows/service';

const url = process.env.BP_WORKFLOW_QA_DB_URL;
if (
  url &&
  (new URL(url).hostname !== '127.0.0.1' || new URL(url).pathname !== '/clinic_workflow_qa')
) {
  throw new Error('clinic workflow integration requires the disposable loopback database');
}

describe.skipIf(!url)('clinic workflow runtime and isolation', () => {
  const db = postgres(url ?? 'postgres://localhost/unused', { max: 4, prepare: false });
  const client = drizzle(db, { schema: pgSchema });
  const org = randomUUID();
  const other = randomUUID();
  const patient = randomUUID();
  const doctor = randomUUID();
  const cashier = randomUUID();
  const cosmetic = randomUUID();
  const outside = randomUUID();
  const assistant = randomUUID();
  const digitizer = randomUUID();
  const product = randomUUID();
  const visit = randomUUID();
  const sale = randomUUID();
  const offer = randomUUID();
  const control = randomUUID();
  const scope = (profileId: string, tenantId = org) => ({ db: client, tenantId, profileId });
  const submit = (
    actor: string,
    caseId: string,
    revision: number,
    command: unknown,
    requestId = randomUUID(),
  ) => runWorkflow(scope(actor), { caseId, revision, command, requestId });

  beforeAll(async () => {
    for (const file of [
      'scripts/qa/seed/clinic-cutover-fixture.sql',
      'supabase/migrations/20261221180300_clinic_workflow_cases.sql',
    ]) {
      await db.unsafe(readFileSync(file, 'utf8')).simple();
    }
    await db`insert into organizations values (${org},'business','active'),(${other},'business','active')`;
    await db`insert into profiles values (${doctor}),(${cashier}),(${cosmetic}),(${outside}),(${assistant}),(${digitizer})`;
    await db`insert into organization_members values (${org},${doctor}),(${org},${cashier}),(${org},${cosmetic}),(${org},${assistant}),(${org},${digitizer}),(${other},${outside})`;
    await db`insert into clinic_workflow_staff(org_id,profile_id,role,cosmetology_products) values
      (${org},${doctor},'doctor','{}'),(${org},${cashier},'cashier','{}'),
      (${org},${cosmetic},'cosmetologist',array[${product}::uuid]),(${other},${outside},'doctor','{}'),
      (${org},${assistant},'administrative-assistant','{}'),(${org},${digitizer},'digitizer','{}')`;
    await db`insert into crm_contacts values (${patient},${org},'Synthetic patient',null,null)`;
    await db`insert into fin_products values (${product},${org},'Synthetic product',true)`;
    await db`insert into clinic_workflow_prices values (${org},${product},'2020-01-01',null,1000,true,true)`;
    await db`insert into clinic_workflow_options values (${org},'payment','cash','Cash')`;
  });
  afterAll(() => db.end());

  it('registers an explicit tenant fence for every workflow table with forced RLS', async () => {
    const tables = await db`
      select c.relname as name, c.relrowsecurity and c.relforcerowsecurity as forced, exists (
        select 1 from pg_policies p where p.schemaname='public' and p.tablename=c.relname
          and p.qual like '%current_org_id%'
      ) as scoped
      from pg_class c join pg_namespace n on n.oid=c.relnamespace
      where n.nspname='public' and c.relkind='r' and c.relname like 'clinic_workflow_%'
    `;
    expect(tables).toHaveLength(6);
    expect(tables.every((row) => row.forced && row.scoped)).toBe(true);
  });

  it('completes a clinical-to-cashier-to-control sequence with replay protection and restricted proof', async () => {
    const at = new Date(Date.now() - 3600_000).toISOString();
    await createWorkflow(scope(doctor), visit, 'clinical', patient);
    const note = {
      at,
      reason: 'Fixture assessment',
      history: 'Historical notes',
      retireHistory: false,
      examination: 'Exam',
      diagnosis: 'Assessment',
      treatmentPlan: 'Discuss',
    };
    const signed = { type: 'consultation', note, finish: true };
    const requestId = randomUUID();
    await submit(doctor, visit, 0, signed, requestId);
    expect(await submit(doctor, visit, 0, signed, requestId)).toMatchObject({ replayed: true });
    await expect(
      submit(
        doctor,
        visit,
        0,
        { ...signed, note: { ...note, reason: 'Changed payload' } },
        requestId,
      ),
    ).rejects.toThrow('request-conflict');
    await expect(submit(doctor, visit, 0, signed)).rejects.toThrow('stale-revision');
    expect(mayPrintClinicWorkflow(await loadClinicWorkflows(scope(doctor), visit))).toBe(false);
    await db`update clinic_workflow_staff set print_documents=true where org_id=${org} and profile_id=${doctor}`;
    expect(mayPrintClinicWorkflow(await loadClinicWorkflows(scope(doctor), visit))).toBe(true);
    await expect(
      loadClinicWorkflows({ ...scope(doctor), ownerFilter: outside }, visit),
    ).rejects.toMatchObject({ status: 404 });
    await expect(loadClinicWorkflows(scope(cashier), visit)).rejects.toMatchObject({ status: 404 });
    await expect(loadClinicWorkflows(scope(outside, other), visit)).rejects.toMatchObject({
      status: 404,
    });

    await createWorkflow(scope(doctor), sale, 'commercial', patient, visit);
    await db`insert into clinic_workflow_case_access values (${org},${sale},${cashier}),(${org},${visit},${cosmetic})`;
    await submit(doctor, sale, 0, { type: 'offer', id: offer, product, kind: 'medical' });
    await submit(doctor, sale, 1, {
      type: 'sale',
      lines: [{ id: offer, product, qty: 1, quoted: 1000, discount: 0, discountKey: '' }],
    });
    await submit(cashier, sale, 2, {
      type: 'payment',
      id: randomUUID(),
      method: 'cash',
      received: 1000,
      allocations: [{ id: randomUUID(), line: offer, amount: 1000 }],
    });
    await submit(doctor, sale, 3, { type: 'evaluate', id: offer, approved: true });
    expect((await loadClinicWorkflows(scope(cashier), sale)).summary).toMatchObject({
      total: 1000,
      paid: 1000,
      open: 0,
    });

    await submit(doctor, visit, 1, {
      type: 'schedule',
      id: control,
      at: new Date(Date.now() + 86400_000).toISOString(),
    });
    await submit(cosmetic, visit, 2, {
      type: 'complete',
      id: control,
      at: new Date(Date.now() - 5000).toISOString(),
      evolution: 'Fixture control',
      examination: '',
      treatmentPlan: '',
    });
    await expect(loadClinicWorkflows(scope(cosmetic), sale)).rejects.toMatchObject({ status: 404 });
    await expect(
      submit(cosmetic, visit, 3, {
        type: 'procedure',
        id: 'initial',
        reference: offer,
        at: new Date().toISOString(),
        saleId: sale,
      }),
    ).rejects.toThrow('procedure-initial-doctor');
    await expect(
      submit(doctor, visit, 3, {
        type: 'procedure',
        id: 'initial',
        reference: offer,
        at,
        saleId: sale,
      }),
    ).rejects.toThrow('procedure-eligibility');
    await submit(cosmetic, visit, 3, {
      type: 'procedure',
      id: control,
      reference: offer,
      at: new Date().toISOString(),
      saleId: sale,
    });
    const result = await loadClinicWorkflows(scope(cosmetic), visit);
    expect(result.purchases).toEqual([
      { sale_id: sale, line_id: offer, label: 'Synthetic product' },
    ]);
    expect(
      result.selected?.domain === 'clinical' && result.selected.body.controls[0]?.procedures,
    ).toHaveLength(1);
    expect(await db`select id from pos_tickets`).toHaveLength(0);
    expect(await db`select id from pos_payments`).toHaveLength(0);
  });

  it('keeps case grants, transcriber custody and clinical paper detail separate', async () => {
    const id = randomUUID();
    await expect(createWorkflow(scope(doctor), id, 'historical', patient)).rejects.toThrow('role');
    await createWorkflow(scope(digitizer), id, 'historical', patient);
    const document = {
      type: 'transcribe',
      reference: 'Synthetic paper',
      occurredOn: '2025-06-01',
      occurredAt: '',
      summary: 'Clinical fixture detail',
      stated: 1000,
      computed: 1200,
      submit: true,
    };
    await submit(digitizer, id, 0, document);
    await expect(loadClinicWorkflows(scope(cashier), id)).rejects.toMatchObject({ status: 404 });
    await db`insert into clinic_workflow_case_access values (${org},${id},${cashier}),(${org},${id},${doctor})`;
    const finance = await loadClinicWorkflows(scope(cashier), id);
    expect(finance.selected?.body).toMatchObject({
      record: { summary: '', occurredAt: '', stated: 1000, computed: 1200 },
    });
    await expect(
      submit(digitizer, id, 1, { type: 'reconcile', reason: 'paper verified' }),
    ).rejects.toThrow('historical-reconciliation');
    await submit(cashier, id, 1, { type: 'reconcile', reason: 'paper verified' });
    await submit(doctor, id, 2, {
      ...document,
      type: 'correct-paper',
      correction: 'Review',
      summary: 'Corrected fixture detail',
    });
    const updated = await loadClinicWorkflows(scope(doctor), id);
    expect(updated.selected?.body).toMatchObject({
      reconciliation: '',
      corrections: [{ previous: { summary: document.summary } }],
    });
    await db.begin(async (tx) => {
      await tx`set local role app_ledger`;
      await tx`select set_config('app.current_org_id',${org},true),set_config('app.current_profile_id',${assistant},true)`;
      expect(
        await tx`update clinic_workflow_cases set body='{}' where id=${id} returning id`,
      ).toHaveLength(0);
      await tx`select set_config('app.current_profile_id',${doctor},true),set_config('app.simulation_role_key','fixture',true)`;
      expect(await tx`select id from clinic_workflow_cases where id=${id}`).toHaveLength(0);
    });
  });
});
