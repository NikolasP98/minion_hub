// @vitest-environment happy-dom
import { createHash, randomUUID } from 'node:crypto';
import * as imported from '../src/server/services/clinic-workflows/imported-history';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as pgSchema from '@minion-stack/db/pg';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { render, within } from '@testing-library/svelte';
import type { ActionResult, SubmitFunction } from '@sveltejs/kit';
import type { ComponentProps } from 'svelte';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  createWorkflow,
  loadClinicWorkflows,
  lookupCommercialWorkflowRequest,
  mayPrintClinicWorkflow,
  openConsultationArrival,
  recordClinicPrint,
  runWorkflow,
} from '../src/server/services/clinic-workflows/service';
import * as coreContext from '../src/server/auth/core-ctx';
import { getCoreDb } from '../src/server/db/pg-client';
import * as pgPool from '../src/server/db/pg-pool';
import { runWithRequestCapabilities } from '../src/server/auth/effective-authority';
import { s3Driver } from '../src/server/storage/drivers/s3';
import { GET as rawFile } from '../src/routes/api/files/[id]/raw/+server';
import { GET as listFilesRoute } from '../src/routes/api/files/+server';
import {
  getAttachmentDownloadUrl,
  listAttachmentsFor,
} from '../src/server/services/attachments.service';
import { resolveAttachmentAccess } from '../src/server/services/attachment-access';
import * as datasets from '../src/server/auth/dataset-ctx';
import * as permissions from '../src/server/services/rbac.service';
import {
  actions as clinicActions,
  load as loadWorkflowPage,
} from '../src/routes/(app)/clinic/workflows/+page.server';
import {
  closeArrival,
  loadReception,
  registerArrival,
} from '../src/server/services/clinic-reception';
import WorkflowPage from '../src/routes/(app)/clinic/workflows/+page.svelte';

const formEnhancers = vi.hoisted(() => new WeakMap<HTMLFormElement, SubmitFunction>());
vi.mock('$app/forms', () => ({
  enhance(form: HTMLFormElement, submit?: SubmitFunction) {
    if (submit) formEnhancers.set(form, submit);
    return { destroy: () => formEnhancers.delete(form) };
  },
}));

function sameOriginPost(url: URL, body: FormData | URLSearchParams) {
  const request = new Request(url, { method: 'POST', body });
  // The DOM fixture omits browser-owned headers at construction time.
  request.headers.set('origin', url.origin);
  return request;
}

import {
  assertActiveClinicalContacts,
  assertClinicalPdfReadback,
  clinicalPdfKey,
  recordImportedClinicalPdfs,
  requireClinicalFileLedger,
} from './bp-clinical-file-ledger';
import { importClinicalPdfBatch } from './bp-clinical-file-storage';
import {
  inspectClinicFileInventory,
  reconcileClinicFileInventory,
} from './bp-clinical-file-reconcile';

const url = process.env.BP_WORKFLOW_QA_DB_URL;
if (!url && process.env.BP_CLINIC_REQUIRED_QA === '1')
  throw new Error('clinic PostgreSQL fixture URL is required');
if (
  url &&
  (new URL(url).hostname !== '127.0.0.1' || new URL(url).pathname !== '/clinic_workflow_qa')
) {
  throw new Error('clinic workflow integration requires the disposable loopback database');
}

describe.skipIf(!url)('clinic workflow runtime and isolation', () => {
  const db = postgres(url ?? 'postgres://localhost/unused', {
    max: 4,
    prepare: false,
    onnotice: () => {},
  });
  const client = drizzle(db, { schema: pgSchema });
  const org = randomUUID();
  const legacyOrg = '613e6475-7c2f-4382-8fe1-b4586f9ee44f';
  const legacyContact = randomUUID();
  const legacyFile = randomUUID();
  const ordinaryFile = randomUUID();
  const ambiguousFile = randomUUID();
  const retiredFile = 'qa-retired-clinic-pdf';
  const retiredContact = '10000000-0000-4000-8000-000000000226';
  const legacyNames = {
    imported: 'Historia clínica - copia app BP 2026-01-02.pdf',
    ambiguous: 'Synthetic prior PDF.pdf',
  };
  const outsideFile = randomUUID();
  const alternateContact = randomUUID();
  const other = randomUUID();
  const patient = randomUUID();
  const doctor = randomUUID();
  const cashier = randomUUID();
  const seller = randomUUID();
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
      'supabase/migrations/20260912090100_attachment_links.sql',
      'supabase/migrations/20260913020000_attachment_file_state.sql',
      'supabase/migrations/20260913030000_attachment_trash.sql',
      'supabase/migrations/20261221180000_clinic_cutover_archive.sql',
      'supabase/migrations/20261221180050_clinic_runtime_enablement.sql',
      'supabase/migrations/20261221180100_clinic_reception_queue.sql',
      'supabase/migrations/20261221180200_clinic_draft_review.sql',
      'supabase/migrations/20261221180300_clinic_workflow_cases.sql',
      'supabase/migrations/20261221180400_clinic_paper_finance.sql',
      'supabase/migrations/20261221180500_clinic_draft_continuation.sql',
      'supabase/migrations/20261221180600_clinic_print_receipts.sql',
    ]) {
      await db.unsafe(readFileSync(file, 'utf8')).simple();
    }
    await db`insert into organizations values (${org},'business','active'),(${other},'business','active')`;
    await db`insert into clinic_cutover.runtime_enablement values (${org},true,true,'synthetic'),(${other},true,true,'synthetic')`;
    await db`insert into profiles values (${doctor}),(${cashier}),(${seller}),(${cosmetic}),(${outside}),(${assistant}),(${digitizer})`;
    await db`insert into organization_members values (${org},${doctor}),(${org},${cashier}),(${org},${seller}),(${org},${cosmetic}),(${org},${assistant}),(${org},${digitizer}),(${other},${outside})`;
    await db`insert into clinic_workflow_staff(org_id,profile_id,role,cosmetology_products) values
      (${org},${doctor},'doctor','{}'),(${org},${cashier},'cashier','{}'),(${org},${seller},'commercial','{}'),
      (${org},${cosmetic},'cosmetologist',array[${product}::uuid]),(${other},${outside},'doctor','{}'),
      (${org},${assistant},'administrative-assistant','{}'),(${org},${digitizer},'digitizer','{}')`;
    await db`update clinic_workflow_staff set reconcile_paper=true,handle_cash=true where org_id=${org} and profile_id=${cashier}`;
    await db`insert into crm_contacts(id,org_id,display_name) values (${patient},${org},'Synthetic patient')`;
    await db`insert into fin_products values (${product},${org},'Synthetic product',true)`;
    await db`insert into clinic_workflow_prices values (${org},${product},'2020-01-01',null,1000,true,true)`;
    await db`insert into clinic_workflow_options(org_id,kind,key,label) values (${org},'payment','cash','Cash')`;
    await db`insert into organizations values (${legacyOrg},'business','active')`;
    await db`insert into clinic_cutover.runtime_enablement values (${legacyOrg},true,true,'synthetic')`;
    await db`insert into organization_members values (${legacyOrg},${doctor}),(${legacyOrg},${cashier})`;
    await db`insert into public.member_roles(org_id,profile_id,role_key) values
      (${legacyOrg},${doctor},'staff'),(${legacyOrg},${cashier},'staff')`;
    await db`insert into public.permission_rules(org_id,role_key,module,can_view,if_owner)
      values (${legacyOrg},'staff','crm',true,false)`;
    await db`insert into clinic_workflow_staff(org_id,profile_id,role)
      values (${legacyOrg},${doctor},'doctor'),(${legacyOrg},${cashier},'cashier')`;
    await db`insert into crm_contacts(id,org_id,display_name,owner_id) values
      (${legacyContact},${legacyOrg},'Synthetic original contact',${doctor}),
      (${alternateContact},${legacyOrg},'Synthetic alternate contact',${cashier})`;
    const name = legacyNames.imported;
    for (const [tenant, file] of [
      [legacyOrg, legacyFile],
      [legacyOrg, ordinaryFile],
      [other, outsideFile],
    ]) {
      await db`insert into files(id,tenant_id,file_name,b2_file_key,content_type,size_bytes,category)
        values (${file!},${tenant!},${name},${tenant + '/attachments/' + file + '/' + name},'application/pdf',10,'attachment')`;
    }
    await db`insert into attachment_links(org_id,file_id,object_type,object_id) values
      (${legacyOrg},${legacyFile},'crm_contact',${legacyContact}),
      (${legacyOrg},${legacyFile},'crm_contact',${alternateContact}),
      (${legacyOrg},${ordinaryFile},'crm_contact',${legacyContact})`;
    await db`insert into attachment_file_state(org_id,file_id,file_key,access_modules)
      values (${legacyOrg},${legacyFile},${legacyOrg + '/attachments/' + legacyFile + '/' + name},array['crm'])`;
    await db`insert into doc_audit_log values (${legacyOrg},'crm_contact',${legacyContact},'attachment.link',
      ${JSON.stringify([{ field: 'fileId', label: 'Attachment', old: null, new: legacyFile }])}::jsonb,
      'Importación app clínica BP (copia 02/01/2026)')`;
    const key = `${legacyOrg}/attachments/${ambiguousFile}/${legacyNames.ambiguous}`;
    await db`insert into files(id,tenant_id,file_name,b2_file_key,content_type,size_bytes,category)
      values (${ambiguousFile},${legacyOrg},${legacyNames.ambiguous},${key},'application/pdf',10,'attachment')`;
    await db`insert into attachment_links(org_id,file_id,object_type,object_id)
      values (${legacyOrg},${ambiguousFile},'crm_contact',${legacyContact})`;
    await db`insert into attachment_file_state(org_id,file_id,file_key,access_modules)
      values (${legacyOrg},${ambiguousFile},${key},array['crm'])`;
    await db`insert into doc_audit_log(org_id,ref_type,ref_id,op,changes,actor_name)
      values (${legacyOrg},'crm_contact',${legacyContact},'attachment.link',
        ${JSON.stringify([{ field: 'fileId', old: null, new: ambiguousFile }])}::jsonb,
        'Importación app clínica BP (copia 02/01/2026)')`;
    await expect(
      db.begin('read only', (tx) => requireClinicalFileLedger(tx, false)),
    ).rejects.toThrow('classification migrations required');
    for (const file of [
      'scripts/qa/seed/clinic-retired-file-fixture.sql',
      'supabase/migrations/20261221180700_clinic_legacy_file_access.sql',
      'supabase/migrations/20261221180800_clinic_legacy_file_inventory.sql',
      'supabase/migrations/20261221180900_clinic_retired_file_disposition.sql',
      'supabase/migrations/20261221181000_clinic_commercial_discards.sql',
      'supabase/migrations/20261221181100_clinic_imported_history.sql',
      'supabase/migrations/20261221181200_clinic_control_print.sql',
      'supabase/migrations/20261221181250_clinic_arrival_kind.sql',
      'supabase/migrations/20261221181300_clinic_consultation_handoff.sql',
      'supabase/migrations/20261221181400_clinic_control_arrival_handoff.sql',
      'supabase/migrations/20261221181500_clinic_atomic_consultation_settlement.sql',
      'supabase/migrations/20261221181600_clinic_archived_encounter_detail.sql',
      'supabase/migrations/20261221181700_clinic_archived_measurements_and_treatments.sql',
      'supabase/migrations/20261221181800_clinic_archived_antecedents.sql',
      'supabase/migrations/20261221181900_clinic_archived_control_filing.sql',
    ]) {
      await db.unsafe(readFileSync(file, 'utf8')).simple();
    }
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

  it.each(['consultation', 'correction'] as const)(
    'keeps repeated fields with their patient on equal-revision %s navigation through save and print',
    async (command) => {
      const doctorCtx = scope(doctor);
      const first = {
        id: randomUUID(),
        contact: randomUUID(),
        name: 'Fixture first',
        allergy: 'Fixture first allergy',
      };
      const second = {
        id: randomUUID(),
        contact: randomUUID(),
        name: 'Fixture second',
        allergy: 'Fixture second allergy',
      };
      const note = {
        at: '2025-01-10T12:00:00.000Z',
        reason: 'Fixture encounter',
        history: '',
        retireHistory: false,
        examination: '',
        diagnosis: 'Fixture diagnosis',
        treatmentPlan: '',
      };
      for (const record of [first, second]) {
        await db`insert into public.crm_contacts(id,org_id,display_name) values (${record.contact},${org},${record.name})`;
        await createWorkflow(doctorCtx, record.id, 'clinical', record.contact);
        await submit(doctor, record.id, 0, {
          type: 'consultation',
          finish: command === 'correction',
          note: {
            ...note,
            repeated: {
              allergies: [
                { substance: record.allergy, reaction: '', severity: '', observation: '' },
              ],
            },
          },
        });
      }
      await db`update public.clinic_workflow_staff set print_documents=true where org_id=${org} and profile_id=${doctor}`;
      const dataset = vi.spyOn(datasets, 'requireDataset').mockResolvedValue(doctorCtx);
      const owner = vi.spyOn(permissions, 'ownerFilter').mockResolvedValue(undefined);
      const print = vi.fn();
      const originalPrint = Object.getOwnPropertyDescriptor(window, 'print');
      Object.defineProperty(window, 'print', { configurable: true, value: print });
      const endpoint = 'https://hub.invalid/clinic/workflows';
      const page = async (id: string, view?: 'print') => {
        const url = new URL(endpoint);
        url.searchParams.set('case', id);
        if (view) url.searchParams.set('view', view);
        return (await loadWorkflowPage({
          url,
          locals: {},
          request: new Request(url),
          setHeaders: () => {},
        } as unknown as Parameters<typeof loadWorkflowPage>[0])) as ComponentProps<
          typeof WorkflowPage
        >['data'];
      };
      const post = (action: 'save' | 'authorizePrint', fields: FormData) => {
        const url = new URL(`${endpoint}?/${action}`);
        const body = new URLSearchParams();
        for (const [key, value] of fields) if (typeof value === 'string') body.append(key, value);
        return clinicActions[action]({
          url,
          locals: {},
          setHeaders: () => {},
          request: sameOriginPost(url, body),
        } as unknown as Parameters<typeof clinicActions.save>[0]);
      };
      const mounted = render(WorkflowPage, { data: await page(first.id), form: null });
      const editor = () =>
        Array.from(mounted.container.querySelectorAll<HTMLFormElement>('form')).find(
          (form) => new FormData(form).get('command') === command,
        )!;
      const beginBrowserPrint = async () => {
        const form = mounted.container.querySelector<HTMLFormElement>(
          'form[action="?/authorizePrint"]',
        )!;
        const formData = new FormData(form);
        const action = new URL(`${endpoint}?/authorizePrint`);
        const update = vi.fn(async () => {});
        const handler = await formEnhancers.get(form)?.({
          formElement: form,
          formData,
          action,
          cancel: () => {},
          controller: new AbortController(),
          submitter: null,
        });
        return async (result: ActionResult) => {
          if (handler) await handler({ formElement: form, formData, action, result, update });
          return update;
        };
      };
      try {
        expect(new FormData(editor()).get('repeated_allergies_substance')).toBe(first.allergy);
        editor().querySelector<HTMLInputElement>(
          'input[name="repeated_allergies_substance"]',
        )!.value = 'Fixture unsaved allergy';
        await mounted.rerender({ data: await page(second.id), form: null });
        const fields = new FormData(editor());
        expect(fields.get('caseId')).toBe(second.id);
        expect(fields.get('revision')).toBe('1');
        fields.set(
          command === 'correction' ? 'reason' : 'finish',
          command === 'correction' ? 'Fixture author review' : 'false',
        );
        if (command === 'correction')
          fields.set('repeated_allergies_reaction', 'Fixture clarified reaction');
        expect(await post('save', fields)).toMatchObject({ saved: true });
        if (command === 'consultation') {
          const savedDraft = await page(second.id);
          expect(savedDraft.selected).toMatchObject({
            revision: 2,
            body: {
              consultation: {
                finalized: false,
                repeated: { allergies: [{ substance: second.allergy }] },
              },
            },
          });
          await mounted.rerender({ data: savedDraft, form: null });
          const finalize = new FormData(editor());
          finalize.set('finish', 'true');
          expect(await post('save', finalize)).toMatchObject({ saved: true });
        }
        const selected = (await page(second.id, 'print')).selected;
        expect(
          selected?.domain === 'clinical' &&
            selected.body.consultation?.repeated?.allergies?.[0]?.substance,
        ).toBe(second.allergy);
        const original = (await page(first.id)).selected;
        expect(
          original?.domain === 'clinical' &&
            original.body.consultation?.repeated?.allergies?.[0]?.substance,
        ).toBe(first.allergy);
        if (command === 'correction') {
          await mounted.rerender({ data: await page(second.id), form: null });
          const comparison = mounted.container.querySelector('details');
          expect(comparison?.textContent).toContain('Fixture clarified reaction');
          expect(comparison?.textContent).not.toContain(first.allergy);
        }
        await mounted.rerender({ data: await page(second.id, 'print'), form: null });
        const document = mounted.container.querySelector<HTMLElement>('#clinic-workflow-document')!;
        expect(document.querySelector('header p')?.textContent).toContain(second.name);
        expect(within(document).getByText(second.allergy, { exact: false })).toBeTruthy();
        expect(document.textContent).not.toContain(first.allergy);
        expect(document.textContent).not.toContain('Fixture unsaved allergy');
        const printFields = new FormData(document.querySelector('form')!);
        dataset.mockResolvedValue(scope(cashier));
        await expect(post('authorizePrint', printFields)).rejects.toMatchObject({ status: 404 });
        const refusedPrint = await beginBrowserPrint();
        expect(await refusedPrint({ type: 'failure', status: 404 })).toHaveBeenCalledOnce();
        expect(print).not.toHaveBeenCalled();
        dataset.mockResolvedValue(doctorCtx);
        const approval = await post('authorizePrint', printFields);
        expect(approval).toEqual({ printable: true });
        const approvedPrint = await beginBrowserPrint();
        const success = {
          type: 'success' as const,
          status: 200,
          data: approval as { printable: boolean },
        };
        await approvedPrint(success);
        expect(print).toHaveBeenCalledOnce();
        expect(
          await db`select case_id,revision,variant from clinic_print_requests where org_id=${org}
          and request_id=${String(printFields.get('requestId'))}::uuid`,
        ).toEqual([
          { case_id: second.id, revision: command === 'consultation' ? 3 : 2, variant: 'case' },
        ]);
        const latePrint = await beginBrowserPrint();
        await mounted.rerender({
          data: await page(first.id, command === 'correction' ? 'print' : undefined),
          form: null,
        });
        await latePrint(success);
        expect(print).toHaveBeenCalledOnce();
      } finally {
        mounted.unmount();
        dataset.mockRestore();
        owner.mockRestore();
        if (originalPrint) Object.defineProperty(window, 'print', originalPrint);
        else Reflect.deleteProperty(window, 'print');
        await db`update public.clinic_workflow_staff set print_documents=false where org_id=${org} and profile_id=${doctor}`;
      }
    },
  );

  it('limits timelines, Lima controls and commercial queues to the admitted cases', async () => {
    const first = randomUUID();
    const second = randomUUID();
    const deal = randomUUID();
    const slot = { type: 'schedule', id: randomUUID(), at: '2038-04-06T03:00:00Z' };
    const note = {
      at: '2020-04-05T12:00:00Z',
      reason: 'Synthetic consultation',
      history: '',
      retireHistory: false,
      examination: '',
      diagnosis: 'Synthetic diagnosis',
      treatmentPlan: '',
    };
    await createWorkflow(scope(doctor), first, 'clinical', patient);
    await createWorkflow(scope(doctor), second, 'clinical', patient);
    await submit(doctor, first, 0, { type: 'consultation', note, finish: true });
    await submit(doctor, second, 0, { type: 'consultation', note, finish: true });
    await createWorkflow(scope(doctor), deal, 'commercial', patient, first);
    await submit(doctor, first, 1, slot);
    await submit(doctor, second, 1, { ...slot, id: randomUUID(), at: '2038-04-06T06:00:00Z' });
    await db`insert into public.clinic_workflow_case_access(org_id,case_id,profile_id) values
      (${org},${first},${cosmetic}),(${org},${deal},${seller})`;
    const lima = await loadClinicWorkflows(scope(doctor), null, {
      view: 'controls',
      day: '2038-04-05',
    });
    expect(lima.events).toEqual([
      expect.objectContaining({ caseId: first, eventId: slot.id, kind: 'scheduled' }),
    ]);
    const ownOnly = await loadClinicWorkflows({ ...scope(doctor), ownerFilter: doctor }, null, {
      view: 'controls',
      day: '2038-04-05',
    });
    expect(ownOnly.events).toEqual([]);
    const timeline = await loadClinicWorkflows(scope(cosmetic), first, { view: 'cases' });
    expect(timeline.events.map((row) => [row.caseId, row.kind])).toEqual([
      [first, 'scheduled'],
      [first, 'consultation'],
    ]);
    await expect(
      loadClinicWorkflows(scope(cashier), null, { view: 'controls', day: '2038-04-05' }),
    ).rejects.toMatchObject({ status: 404 });
    const queue = await loadClinicWorkflows(scope(seller), null, { view: 'commercial' });
    expect(queue.list).toEqual([expect.objectContaining({ id: deal, domain: 'commercial' })]);
    const outsider = await loadClinicWorkflows(scope(outside, other), null, {
      view: 'controls',
      day: '2038-04-05',
    });
    expect(outsider.events).toEqual([]);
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
    const printRequest = randomUUID();
    await expect(
      recordClinicPrint(scope(doctor), visit, 0, printRequest, { variant: 'case', entry: 0 }),
    ).rejects.toThrow('stale-revision');
    await expect(
      recordClinicPrint(scope(doctor), visit, 1, printRequest, { variant: 'payment', entry: 0 }),
    ).rejects.toMatchObject({ status: 404 });
    expect(
      await recordClinicPrint(scope(doctor), visit, 1, printRequest, { variant: 'case', entry: 0 }),
    ).toEqual({ printable: true });
    expect(
      await recordClinicPrint(scope(doctor), visit, 1, printRequest, { variant: 'case', entry: 0 }),
    ).toEqual({ printable: true });
    expect(await db`select id from clinic_workflow_cases where id=${visit}`).toHaveLength(1);
    expect(
      await db`select request_id from clinic_print_requests where case_id=${visit}`,
    ).toHaveLength(1);
    await expect(
      loadClinicWorkflows({ ...scope(doctor), ownerFilter: outside }, visit),
    ).rejects.toMatchObject({ status: 404 });
    await expect(loadClinicWorkflows(scope(cashier), visit)).rejects.toMatchObject({ status: 404 });
    await expect(loadClinicWorkflows(scope(outside, other), visit)).rejects.toMatchObject({
      status: 404,
    });

    await createWorkflow(scope(doctor), sale, 'commercial', patient, visit);
    await db`insert into clinic_workflow_case_access values (${org},${sale},${cashier}),(${org},${sale},${seller}),(${org},${visit},${cosmetic})`;
    await submit(doctor, sale, 0, { type: 'offer', id: offer, product, kind: 'medical' });
    await submit(seller, sale, 1, {
      type: 'sale',
      lines: [{ id: offer, product, qty: 1, quoted: 1000, discount: 0, discountKey: '' }],
    });
    const paymentRequest = randomUUID();
    await submit(
      cashier,
      sale,
      2,
      {
        type: 'payment',
        id: randomUUID(),
        method: 'cash',
        received: 1000,
        allocations: [{ id: randomUUID(), line: offer, amount: 1000 }],
      },
      paymentRequest,
    );
    expect(await lookupCommercialWorkflowRequest(scope(cashier), sale, paymentRequest)).toEqual({
      committed: true,
    });
    expect(await lookupCommercialWorkflowRequest(scope(seller), sale, paymentRequest)).toEqual({
      committed: false,
    });
    expect(await lookupCommercialWorkflowRequest(scope(cashier), sale, randomUUID())).toEqual({
      committed: false,
    });
    await expect(
      lookupCommercialWorkflowRequest(scope(outside, other), sale, paymentRequest),
    ).rejects.toMatchObject({ status: 404 });
    await submit(doctor, sale, 3, { type: 'evaluate', id: offer, approved: true });
    expect((await loadClinicWorkflows(scope(cashier), sale)).summary).toMatchObject({
      total: 1000,
      paid: 1000,
      open: 0,
    });

    const clinical = await loadClinicWorkflows(scope(doctor), sale);
    const deal = await loadClinicWorkflows(scope(seller), sale);
    expect(clinical.selected?.body).toMatchObject({
      lines: [],
      payments: [],
      movements: [],
      closedLines: [],
    });
    expect(clinical.prices[0]).toMatchObject({ unit: null });
    expect(clinical.summary).toBeNull();
    expect(deal.selected?.body).toMatchObject({
      lines: [{ quoted: 1000 }],
      pricingLocked: true,
      payments: [],
    });
    expect(deal.options).toEqual([]);
    expect(deal.summary).toBeNull();
    await db`update clinic_workflow_staff set print_documents=true where org_id=${org} and profile_id in (${doctor},${seller})`;
    await expect(
      recordClinicPrint(scope(doctor), sale, 4, randomUUID(), { variant: 'payment', entry: 0 }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      recordClinicPrint(scope(seller), sale, 4, randomUUID(), { variant: 'case', entry: 0 }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      db.begin(async (tx) => {
        await tx`set local role app_ledger`;
        await tx`select set_config('app.current_org_id',${org},true),set_config('app.current_profile_id',${doctor},true)`;
        await tx`select body from public.clinic_workflow_cases where id=${sale}`;
      }),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      db.begin(async (tx) => {
        await tx`set local role app_ledger`;
        await tx`select set_config('app.current_org_id',${org},true),set_config('app.current_profile_id',${doctor},true)`;
        await tx`update public.clinic_workflow_cases set body='{"payments":[]}' where id=${sale}`;
      }),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      db.begin(async (tx) => {
        await tx`set local role app_ledger`;
        await tx`select set_config('app.current_org_id',${org},true),set_config('app.current_profile_id',${seller},true)`;
        await tx`update public.clinic_workflow_cases set body='{"offers":[]}' where id=${sale}`;
      }),
    ).rejects.toMatchObject({ code: '42501' });
    await db`update clinic_workflow_staff set print_documents=true where org_id=${org} and profile_id=${cashier}`;
    expect(
      await recordClinicPrint(scope(cashier), sale, 4, randomUUID(), {
        variant: 'payment',
        entry: 0,
      }),
    ).toEqual({ printable: true });

    await expect(
      submit(doctor, sale, 4, {
        type: 'sale',
        lines: [{ id: offer, product, qty: 1, quoted: 1000, discount: 0, discountKey: '' }],
      }),
    ).rejects.toThrow('sale-locked');
    await db`update clinic_workflow_staff set handle_cash=false where org_id=${org} and profile_id=${cashier}`;
    await expect(loadClinicWorkflows(scope(cashier), sale)).rejects.toMatchObject({ status: 404 });
    await expect(
      lookupCommercialWorkflowRequest(scope(cashier), sale, paymentRequest),
    ).rejects.toMatchObject({ status: 404 });
    await db`update clinic_workflow_staff set handle_cash=true where org_id=${org} and profile_id=${cashier}`;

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
    ).rejects.toThrow('procedure-sale');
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

  it('checks price, settled value, and dated medical decisions at the procedure time', async () => {
    const sourceVisit = randomUUID();
    const sourceSale = randomUUID();
    await createWorkflow(scope(doctor), sourceVisit, 'clinical', patient);
    await db`insert into clinic_workflow_cases(org_id,id,domain,contact_id,creator,clinical_origin,body,revision)
      values (${org},${sourceSale},'commercial',${patient},${doctor},${sourceVisit},${JSON.stringify(
        {
          lines: [
            {
              id: 'paid',
              product,
              qty: 2,
              quoted: 500,
              discount: 0,
              performable: true,
              pricedAt: '2026-01-01T12:00:10Z',
              requiresEvaluation: true,
            },
            {
              id: 'reversed',
              product,
              qty: 1,
              quoted: 500,
              discount: 0,
              performable: true,
              pricedAt: '2026-01-01T12:00:10Z',
              requiresEvaluation: false,
            },
            {
              id: 'free',
              product,
              qty: 1,
              quoted: 0,
              discount: 0,
              performable: true,
              pricedAt: '2026-01-01T12:00:10Z',
              approvedFree: true,
            },
          ],
          offers: [
            {
              id: 'paid',
              evaluationEvents: [
                { at: '2026-01-01T12:00:31Z', approved: true },
                { at: '2026-01-01T12:00:45Z', approved: false },
              ],
            },
          ],
          payments: [
            {
              at: '2026-01-01T12:00:25Z',
              allocations: [
                { id: 'a', line: 'paid', amount: 1000 },
                { id: 'b', line: 'reversed', amount: 500 },
              ],
            },
          ],
          movements: [
            {
              mode: 'refund',
              at: '2026-01-01T12:00:34Z',
              allocations: [{ allocation: 'a', amount: 200 }],
            },
            {
              mode: 'reverse',
              at: '2026-01-01T12:00:40Z',
              allocations: [{ allocation: 'b', amount: 50 }],
            },
            {
              mode: 'refund',
              at: '2026-01-01T12:00:51Z',
              allocations: [{ allocation: 'a', amount: 800 }],
            },
          ],
          closedLines: [{ id: 'paid', at: '2026-01-01T12:02:00Z' }],
        },
      )}::text::jsonb,0)`;
    await db.begin(async (tx) => {
      await tx`set local role app_ledger`;
      await tx`select set_config('app.current_org_id',${org},true),set_config('app.current_profile_id',${doctor},true)`;
      const proof = async (line: string, time: string) =>
        (
          await tx`
        select quantity,fully_paid,approved from public.clinic_workflow_purchase_proof(${sourceVisit},${sourceSale},${line},${time})
      `
        )[0];
      expect(await proof('paid', '2026-01-01T12:00:00Z')).toBeUndefined();
      expect(await proof('paid', '2026-01-01T12:00:15Z')).toMatchObject({
        quantity: 0,
        fully_paid: false,
      });
      expect(await proof('paid', '2026-01-01T12:00:30Z')).toMatchObject({
        quantity: 2,
        fully_paid: true,
        approved: false,
      });
      expect(await proof('paid', '2026-01-01T12:00:35Z')).toMatchObject({
        quantity: 2,
        fully_paid: true,
        approved: true,
      });
      expect(await proof('paid', '2026-01-01T12:00:46Z')).toMatchObject({
        quantity: 2,
        fully_paid: true,
        approved: false,
      });
      expect(await proof('paid', '2026-01-01T12:00:55Z')).toMatchObject({
        quantity: 0,
        fully_paid: false,
      });
      expect(await proof('reversed', '2026-01-01T12:00:35Z')).toMatchObject({
        quantity: 1,
        fully_paid: true,
      });
      expect(await proof('reversed', '2026-01-01T12:00:45Z')).toMatchObject({
        quantity: 0,
        fully_paid: false,
      });
      expect(await proof('free', '2026-01-01T12:00:55Z')).toMatchObject({
        quantity: 1,
        fully_paid: true,
      });
      expect(await proof('paid', '2026-01-01T12:02:00Z')).toBeUndefined();
    });
  });

  it('retains an explicit free quote as of treatment when the sale is repriced or the line is removed', async () => {
    const date = new Date(Date.now() - 3600_000).toISOString();
    const appointment = randomUUID();
    const deal = randomUUID();
    const serviceItem = randomUUID();
    const replacement = randomUUID();
    await createWorkflow(scope(doctor), appointment, 'clinical', patient);
    await submit(doctor, appointment, 0, {
      type: 'consultation',
      finish: true,
      note: {
        at: date,
        reason: 'Fixture',
        history: '',
        retireHistory: false,
        examination: 'Fixture',
        diagnosis: 'Fixture',
        treatmentPlan: '',
      },
    });
    await db`insert into fin_products values (${serviceItem},${org},'Fixture service',true)`;
    await db`insert into clinic_workflow_prices values (${org},${serviceItem},'2026-01-01',null,0,false,true)`;
    await createWorkflow(scope(doctor), deal, 'commercial', patient, appointment);
    await db`insert into clinic_workflow_case_access values (${org},${deal},${seller})`;
    await submit(doctor, deal, 0, {
      type: 'offer',
      id: 'free',
      product: serviceItem,
      kind: 'medical',
    });
    const quote = {
      id: 'free',
      product: serviceItem,
      qty: 1,
      quoted: 0,
      discount: 0,
      discountKey: '',
    };
    await submit(seller, deal, 1, { type: 'sale', lines: [quote] });
    const timestamp = async () => (await db<{ at: string }[]>`select now()::text at`)[0]!.at;
    const freeAt = await timestamp();
    await db`update clinic_workflow_prices set unit_cents=250 where org_id=${org} and product_id=${serviceItem}`;
    await submit(seller, deal, 2, { type: 'sale', lines: [{ ...quote, quoted: 250 }] });
    const paidRateAt = await timestamp();
    await submit(seller, deal, 3, { type: 'offer', id: replacement, product, kind: 'catalogue' });
    await submit(seller, deal, 4, {
      type: 'sale',
      lines: [{ ...quote, id: replacement, product, quoted: 1000 }],
    });
    const removedAt = await timestamp();
    await db.begin(async (tx) => {
      await tx`set local role app_ledger`;
      await tx`select set_config('app.current_org_id',${org},true),set_config('app.current_profile_id',${doctor},true)`;
      const proof = (at: string) => tx`select fully_paid,quantity
        from public.clinic_workflow_purchase_proof(${appointment},${deal},'free',${at})`;
      expect(await proof(freeAt)).toEqual([{ fully_paid: true, quantity: 1 }]);
      expect(await proof(paidRateAt)).toEqual([{ fully_paid: false, quantity: 0 }]);
      expect(await proof(removedAt)).toEqual([]);
      expect(
        await tx`select line_id from public.clinic_workflow_purchase_choices(${appointment})`,
      ).toContainEqual({ line_id: 'free' });
    });
  });

  it('requires audited dispositions for held and ambiguous file inventory before activation', async () => {
    const admitted = () =>
      db.begin(async (tx) => {
        await tx`set local role app_ledger`;
        await tx`select set_config('app.current_org_id',${legacyOrg},true),
        set_config('app.current_profile_id',${doctor},true)`;
        return tx`select public.clinic_runtime_admitted(${legacyOrg}) admitted`;
      });
    expect(await admitted()).toEqual([{ admitted: false }]);
    await db.begin(async (tx) => {
      await tx`set local role authenticated`;
      await tx`select set_config('app.current_org_id',${legacyOrg},true)`;
      expect(await tx`select id from public.files order by id`).toEqual([{ id: ordinaryFile }]);
    });
    const inventory = await db.begin('read only', inspectClinicFileInventory);
    expect(inventory.map((file) => [file.fileId, file.classified, file.held])).toEqual(
      [
        [ambiguousFile, false, true],
        [legacyFile, true, false],
        [ordinaryFile, false, false],
        [retiredFile, false, true],
      ].sort(([a], [b]) => String(a).localeCompare(String(b))),
    );
    expect(
      await db`select object_id from public.attachment_trash where file_id=${retiredFile}`,
    ).toEqual([{ object_id: retiredContact }]);
    expect(
      await db`select file_id from public.attachment_links where file_id=${retiredFile}`,
    ).toEqual([]);
    const manifest = {
      orgId: legacyOrg,
      operatorId: doctor,
      inventoryRef: 'sealed inventory fixture',
      approvalRef: 'fixture approval',
      files: inventory.map((file) => ({
        fileId: file.fileId,
        storageKey: file.storageKey,
        sizeBytes: Number(file.sizeBytes),
        evidenceRef: 'fixture source receipt',
        ...(file.fileId === ordinaryFile
          ? { decision: 'ordinary' }
          : file.fileId === retiredFile
            ? { decision: 'retired-clinical', contactId: retiredContact }
            : { decision: 'clinical', contactId: legacyContact }),
      })),
    };
    const sealed = JSON.stringify(manifest);
    const digest = (source: string) => createHash('sha256').update(source).digest('hex');
    await expect(reconcileClinicFileInventory(db, sealed, '0'.repeat(64))).rejects.toThrow(
      'approval mismatch',
    );
    await expect(
      reconcileClinicFileInventory(
        db,
        JSON.stringify({
          ...manifest,
          files: manifest.files.filter((file) => file.fileId !== ordinaryFile),
        }),
      ),
    ).rejects.toThrow('missing reviewed decisions');
    const conflicting = JSON.stringify({
      ...manifest,
      files: manifest.files.map((file) =>
        file.fileId === ambiguousFile ? { ...file, contactId: alternateContact } : file,
      ),
    });
    await expect(
      reconcileClinicFileInventory(db, conflicting, digest(conflicting)),
    ).rejects.toThrow('verified active original attachment');
    for (const [change, message] of [
      [{ decision: 'ordinary' }, 'cannot be released as ordinary'],
      [{ decision: 'clinical' }, 'verified active original attachment'],
      [{ contactId: alternateContact }, 'another original contact'],
      [{ sizeBytes: 11 }, 'differs from approved inventory'],
    ] as const) {
      const edited = JSON.stringify({
        ...manifest,
        files: manifest.files.map((file) =>
          file.fileId === retiredFile ? { ...file, ...change } : file,
        ),
      });
      await expect(reconcileClinicFileInventory(db, edited, digest(edited))).rejects.toThrow(
        message,
      );
    }
    expect(await admitted()).toEqual([{ admitted: false }]);
    // The operator runs this entry point under Bun. Exercise the real CLI
    // and its JSON bindings as well as the transaction helper under Node.
    const workspace = mkdtempSync(join(tmpdir(), 'clinic-file-cli-'));
    try {
      const manifestPath = join(workspace, 'manifest.json');
      const envPath = join(workspace, 'operator.env');
      writeFileSync(manifestPath, sealed, { mode: 0o600 });
      writeFileSync(
        envPath,
        `SUPABASE_DB_URL=${url}\nBP_CLINICAL_FILE_MANIFEST=${manifestPath}\n`,
        { mode: 0o600 },
      );
      const cli = execFileSync(
        'bun',
        [`--env-file=${envPath}`, 'scripts/bp-clinical-file-reconcile.ts'],
        {
          encoding: 'utf8',
          env: { PATH: process.env.PATH },
          timeout: 5000,
        },
      );
      expect(JSON.parse(cli)).toEqual({
        files: 4,
        clinical: 2,
        retained: 1,
        ordinary: 1,
        applied: false,
      });
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
    expect(await reconcileClinicFileInventory(db, sealed)).toEqual({
      files: 4,
      clinical: 2,
      retained: 1,
      ordinary: 1,
      applied: false,
    });
    expect(await admitted()).toEqual([{ admitted: false }]);

    expect(await reconcileClinicFileInventory(db, sealed, digest(sealed))).toMatchObject({
      applied: true,
    });
    await reconcileClinicFileInventory(db, sealed, digest(sealed));
    expect(
      await db`select count(*)::int count from clinic_cutover.legacy_file_inventory_receipts`,
    ).toEqual([{ count: 1 }]);
    expect(await db`select file_id from clinic_cutover.legacy_file_holds`).toEqual([]);
    expect(await db`select file_id from clinic_cutover.legacy_file_grants`).toEqual([]);
    expect(
      await db`select contact_id,retained_at is not null retained from clinic_cutover.legacy_clinical_files
      where org_id=${legacyOrg} and file_id=${retiredFile}`,
    ).toEqual([{ contact_id: retiredContact, retained: true }]);
    expect(
      await db`select deleted_at is not null retired from public.crm_contacts where id=${retiredContact}`,
    ).toEqual([{ retired: true }]);
    expect(
      await db`select decisions @> ${JSON.stringify([{ fileId: retiredFile, contactId: retiredContact, decision: 'retired-clinical' }])}::text::jsonb as audited
      from clinic_cutover.legacy_file_inventory_receipts where org_id=${legacyOrg} and manifest_digest=${digest(sealed)}`,
    ).toEqual([{ audited: true }]);
    expect(await admitted()).toEqual([{ admitted: true }]);
  });

  it('gates legacy clinical PDF lists and every fresh download without affecting unrelated attachments', async () => {
    const ctx = vi.spyOn(coreContext, 'getCoreCtx');
    const cap = vi
      .spyOn(permissions, 'hasOrgCapability')
      .mockImplementation(async (_locals, module) => module === 'crm');
    const filter = vi.spyOn(permissions, 'ownerFilter').mockResolvedValue(undefined);
    const sign = vi
      .spyOn(s3Driver, 'getSignedUrl')
      .mockResolvedValue('https://storage.invalid/fixture');
    const fetchBlob = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('synthetic PDF bytes'));
    const select = (profile: string) => {
      ctx.mockResolvedValue(scope(profile, legacyOrg));
      return { user: { supabaseId: profile } } as App.Locals;
    };
    const list = async (locals: App.Locals) =>
      (
        (await (
          await listFilesRoute({
            locals,
            url: new URL('https://hub.invalid/api/files'),
          } as Parameters<typeof listFilesRoute>[0])
        ).json()) as { files: { id: string }[] }
      ).files
        .map((file) => file.id)
        .sort();
    const raw = (locals: App.Locals) =>
      rawFile({
        locals,
        params: { id: legacyFile },
        fetch: fetchBlob,
      } as unknown as Parameters<typeof rawFile>[0]);
    try {
      const treating = select(doctor);
      expect(await list(treating)).toEqual([ordinaryFile]);
      expect((await raw(treating)).status).toBe(404);
      await db`insert into clinic_cutover.legacy_file_grants values (${legacyOrg},${legacyFile},${doctor}),(${legacyOrg},${legacyFile},${cashier})`;
      expect(await list(treating)).toEqual([legacyFile, ordinaryFile].sort());
      const access = await resolveAttachmentAccess(treating, scope(doctor, legacyOrg));
      expect(await getAttachmentDownloadUrl(scope(doctor, legacyOrg), legacyFile, access)).toEqual({
        url: '/api/files/' + legacyFile + '/raw',
      });
      expect(sign).not.toHaveBeenCalled();
      expect(
        await listAttachmentsFor(scope(doctor, legacyOrg), 'crm_contact', alternateContact, access),
      ).toEqual([]);
      const allowed = await raw(treating);
      expect(allowed.status).toBe(200);
      expect(allowed.headers.get('location')).toBeNull();
      expect(allowed.headers.get('cache-control')).toBe('private, no-store');
      expect(await allowed.text()).toBe('synthetic PDF bytes');

      const finance = select(cashier);
      expect(await list(finance)).toEqual([ordinaryFile]);
      expect((await raw(finance)).status).toBe(404);
      select(doctor);
      filter.mockResolvedValue(cashier);
      expect(await list(treating)).toEqual([]);
      expect((await raw(treating)).status).toBe(404);
      filter.mockResolvedValue(undefined);

      await db`update clinic_cutover.runtime_enablement set enabled=false where org_id=${legacyOrg}`;
      expect(await list(treating)).toEqual([ordinaryFile]);
      expect((await raw(treating)).status).toBe(404);
      await db`update clinic_cutover.runtime_enablement set enabled=true where org_id=${legacyOrg}`;
      await db`delete from clinic_cutover.legacy_file_grants where file_id=${legacyFile} and profile_id=${doctor}`;
      expect(await list(treating)).toEqual([ordinaryFile]);
      expect((await raw(treating)).status).toBe(404);
      expect(fetchBlob).toHaveBeenCalledTimes(1);
      expect(sign).toHaveBeenCalledTimes(1);

      // Stop the actual route after it has loaded the file and links but before
      // it reads the current grant. Revocation must never select the redirect.
      const grantDoctor = () => db`insert into clinic_cutover.legacy_file_grants
        values (${legacyOrg},${legacyFile},${doctor})`;
      const revokeDoctor = () => db`delete from clinic_cutover.legacy_file_grants
        where org_id=${legacyOrg} and file_id=${legacyFile} and profile_id=${doctor}`;
      await grantDoctor();
      const blockedRequest = await db.begin(async (tx) => {
        await tx`lock public.attachment_file_state in access exclusive mode`;
        const response = Promise.resolve(raw(treating));
        const start = Date.now();
        while (
          !(
            await tx`select 1 from pg_locks
          where relation='public.attachment_file_state'::regclass and not granted`
          ).length
        ) {
          if (Date.now() - start > 3000)
            throw new Error('Download did not reach the fixture barrier');
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        await tx`delete from clinic_cutover.legacy_file_grants
          where org_id=${legacyOrg} and file_id=${legacyFile} and profile_id=${doctor}`;
        return { response };
      });
      const denied = await blockedRequest.response;
      expect(denied.status).toBe(404);
      expect(denied.headers.has('location')).toBe(false);
      expect(sign).toHaveBeenCalledTimes(1);
      expect(fetchBlob).toHaveBeenCalledTimes(1);

      // A later revocation can occur after the server-only fetch has begun.
      // It must cancel the body and keep it behind the authenticated route.
      await grantDoctor();
      const cancel = vi.fn();
      fetchBlob.mockImplementationOnce(async () => {
        await revokeDoctor();
        return new Response(new ReadableStream({ cancel }));
      });
      const revokedBeforeDelivery = await raw(treating);
      expect(revokedBeforeDelivery.status).toBe(404);
      expect(revokedBeforeDelivery.headers.has('location')).toBe(false);
      expect(await revokedBeforeDelivery.text()).not.toContain('synthetic PDF bytes');
      expect(cancel).toHaveBeenCalledOnce();
      expect(sign.mock.calls.map(([, ttl]) => ttl)).toEqual([60, 60]);

      const fromBrowser = (tenant: string) =>
        db.begin(async (tx) => {
          await tx`set local role authenticated`;
          await tx`select set_config('app.current_org_id',${tenant},true)`;
          return tx`select id from public.files order by id`;
        });
      await db.begin(async (tx) => {
        await tx`set local role app_ledger`;
        await tx`select set_config('app.current_org_id',${legacyOrg},true),
          set_config('app.current_profile_id',${doctor},true)`;
        expect(
          await tx`select public.clinic_file_upload_fits(${legacyOrg},1,40) denied,
          public.clinic_file_upload_fits(${legacyOrg},1,41) allowed,
          public.clinic_file_upload_fits(${other},0,100) wrong_tenant`,
        ).toEqual([{ denied: false, allowed: true, wrong_tenant: false }]);
      });
      // RLS must still evaluate for browser roles, without admitting either
      // the private helper or the app-only wrapper as a browser RPC.
      for (const role of ['anon', 'authenticated']) {
        expect(
          await db`select has_schema_privilege(${role},'clinic_cutover','USAGE') private_usage,
          has_function_privilege(${role},'public.is_legacy_clinical_file(text,text)','EXECUTE') exposed_rpc`,
        ).toEqual([{ private_usage: false, exposed_rpc: false }]);
        for (const schema of ['clinic_cutover', 'public']) {
          await expect(
            db.begin(async (tx) => {
              await tx`set local role ${tx(role)}`;
              await tx`select ${tx(schema)}.is_legacy_clinical_file(${legacyOrg},${legacyFile})`;
            }),
          ).rejects.toMatchObject({ code: '42501' });
        }
      }
      expect(await fromBrowser(legacyOrg)).toEqual([{ id: ordinaryFile }]);
      expect(await fromBrowser(other)).toEqual([{ id: outsideFile }]);
      expect(
        await db`select file_id from clinic_cutover.legacy_clinical_files order by file_id`,
      ).toEqual([ambiguousFile, legacyFile, retiredFile].sort().map((file_id) => ({ file_id })));
      expect(
        await db`select file_id from public.attachment_links where file_id=${legacyFile}`,
      ).toHaveLength(2);
    } finally {
      ctx.mockRestore();
      cap.mockRestore();
      filter.mockRestore();
      sign.mockRestore();
    }
  }, 20_000);

  it('keeps a retained PDF private even with an app grant, restored contact and original link', async () => {
    const ctx = vi.spyOn(coreContext, 'getCoreCtx').mockResolvedValue(scope(doctor, legacyOrg));
    const sign = vi
      .spyOn(s3Driver, 'getSignedUrl')
      .mockResolvedValue('https://storage.invalid/fixture');
    const fetchBlob = vi.fn<typeof fetch>();
    const locals = {
      user: { supabaseId: doctor, role: 'user' },
      tenantCtx: { tenantId: legacyOrg },
    } as unknown as App.Locals;
    try {
      // The inventory operation did not grant access or restore this contact.
      // Simulate both as independent later CRM/staff operations.
      await db`insert into clinic_cutover.legacy_file_grants values (${legacyOrg},${retiredFile},${doctor})`;
      await db`update public.crm_contacts set deleted_at=null where id=${retiredContact}`;
      await db`insert into public.attachment_links(org_id,file_id,object_type,object_id)
        values (${legacyOrg},${retiredFile},'crm_contact',${retiredContact})`;
      const admitted = await client.transaction((tx) =>
        permissions.resolveCommittedBrowserCapabilities(tx, legacyOrg, doctor),
      );
      expect(admitted?.capabilities.can('crm', 'view')).toBe(true);
      await runWithRequestCapabilities(
        { orgId: legacyOrg, profileId: doctor, capabilities: admitted!.capabilities },
        async () => {
          const access = await resolveAttachmentAccess(locals, scope(doctor, legacyOrg));
          expect(
            await listAttachmentsFor(
              scope(doctor, legacyOrg),
              'crm_contact',
              retiredContact,
              access,
            ),
          ).toEqual([]);
          const response = await rawFile({
            locals,
            params: { id: retiredFile },
            fetch: fetchBlob,
          } as unknown as Parameters<typeof rawFile>[0]);
          expect(response.status).toBe(404);
          expect(response.headers.has('location')).toBe(false);
        },
      );
      expect(sign).not.toHaveBeenCalled();
      expect(fetchBlob).not.toHaveBeenCalled();
      await expect(
        db.begin((tx) =>
          assertClinicalPdfReadback(
            tx,
            [{ fileId: retiredFile, contactId: retiredContact, sizeBytes: 10 }],
            '2026-01-02',
          ),
        ),
      ).rejects.toThrow('original attachment readback failed');
      for (const role of ['anon', 'authenticated', 'service_role', 'app_ledger']) {
        expect(
          await db`select has_table_privilege(${role},'clinic_cutover.legacy_retired_file_evidence','SELECT') evidence,
          has_table_privilege(${role},'clinic_cutover.legacy_clinical_files','UPDATE') classification_write`,
        ).toEqual([{ evidence: false, classification_write: false }]);
      }
    } finally {
      await db`update public.crm_contacts set deleted_at=now() where id=${retiredContact}`;
      await db`delete from clinic_cutover.legacy_file_grants where file_id=${retiredFile}`;
      ctx.mockRestore();
      sign.mockRestore();
    }
  });

  it('rechecks committed CRM authority at delivery and retains the request ceiling', async () => {
    const generalSql: string[] = [];
    const transactionSql: string[] = [];
    const general = postgres(url!, {
      ...pgPool.PG_WIRE_OPTIONS,
      max: 1,
      debug: (_connection, query) => generalSql.push(query),
    });
    const dedicated = postgres(url!, {
      ...pgPool.PG_WIRE_OPTIONS,
      max: 1,
      debug: (_connection, query) => transactionSql.push(query),
    });
    // Inject the owned physical clients at the pool boundary. The route uses
    // the real managed Drizzle handle and the production adapter selection.
    const generalPool = vi.spyOn(pgPool, 'getPgClient').mockReturnValue(general);
    const rlsPool = vi.spyOn(pgPool, 'getRlsPgClient').mockReturnValue(dedicated);
    const auth = vi.spyOn(coreContext, 'getCoreCtx').mockResolvedValue({
      ...scope(doctor, legacyOrg),
      db: getCoreDb(),
    });
    const sign = vi
      .spyOn(s3Driver, 'getSignedUrl')
      .mockResolvedValue('https://storage.invalid/fixture');
    const { resolveCommittedBrowserCapabilities } =
      await import('../src/server/services/rbac.service');
    const update = (view: boolean, ownerOnly: boolean) => db`
      update public.permission_rules set can_view=${view},if_owner=${ownerOnly}
      where org_id=${legacyOrg} and role_key='staff' and module='crm'`;
    const setOwner = (owner: string) =>
      db`update public.crm_contacts set owner_id=${owner} where id=${legacyContact}`;
    const locals = {
      user: { supabaseId: doctor, role: 'user' },
      tenantCtx: { tenantId: legacyOrg },
    } as unknown as App.Locals;
    await db`insert into clinic_cutover.legacy_file_grants values (${legacyOrg},${legacyFile},${doctor})`;
    try {
      for (const scenario of [
        {
          name: 'revoked CRM view',
          before: false,
          owner: cashier,
          after: () => update(false, false),
        },
        {
          name: 'tightened CRM owner scope',
          before: false,
          owner: cashier,
          after: () => update(true, true),
        },
        {
          name: 'admitted owner scope survives a later broader role',
          before: true,
          owner: doctor,
          after: async () => {
            await update(true, false);
            await setOwner(cashier);
          },
        },
        {
          name: 'unchanged clinical access delivers on the dedicated pool',
          before: true,
          owner: doctor,
          after: async () => {},
          allowed: true,
        },
      ]) {
        await update(true, scenario.before);
        await setOwner(scenario.owner);
        const admitted = await client.transaction(
          (tx) => resolveCommittedBrowserCapabilities(tx, legacyOrg, doctor),
          { isolationLevel: 'repeatable read', accessMode: 'read only' },
        );
        expect(admitted?.capabilities.can('crm', 'view')).toBe(true);
        const cancel = vi.fn();
        let delivery = 0;
        const fetchBlob = vi.fn<typeof fetch>().mockImplementationOnce(async () => {
          await scenario.after();
          delivery = transactionSql.length;
          return new Response(
            new ReadableStream({
              start(controller) {
                if (scenario.allowed) {
                  controller.enqueue(new TextEncoder().encode('synthetic PDF bytes'));
                  controller.close();
                }
              },
              cancel,
            }),
          );
        });
        const response = await runWithRequestCapabilities(
          {
            orgId: legacyOrg,
            profileId: doctor,
            capabilities: admitted!.capabilities,
          },
          () =>
            rawFile({
              locals,
              params: { id: legacyFile },
              fetch: fetchBlob,
            } as unknown as Parameters<typeof rawFile>[0]),
        );
        expect(response.status, scenario.name).toBe(scenario.allowed ? 200 : 404);
        expect(response.headers.has('location')).toBe(false);
        expect(fetchBlob).toHaveBeenCalledOnce();
        expect(cancel).toHaveBeenCalledTimes(scenario.allowed ? 0 : 1);
        const finalQueries = transactionSql.slice(delivery);
        expect(finalQueries[0]).toMatch(/^begin\b/i);
        expect(finalQueries).toContain('set transaction isolation level repeatable read read only');
        if (scenario.allowed) {
          expect(finalQueries.some((query) => query.includes("set_config('role'"))).toBe(true);
          expect(await response.text()).toBe('synthetic PDF bytes');
        }
        expect(
          await db`select 1 from clinic_cutover.legacy_file_grants
          where org_id=${legacyOrg} and file_id=${legacyFile} and profile_id=${doctor}`,
        ).toHaveLength(1);
      }
      expect(sign.mock.calls.map(([, ttl]) => ttl)).toEqual([60, 60, 60, 60]);
      expect(generalSql).toEqual([]);
    } finally {
      await update(true, false);
      await setOwner(doctor);
      await db`delete from clinic_cutover.legacy_file_grants
        where org_id=${legacyOrg} and file_id=${legacyFile} and profile_id=${doctor}`;
      auth.mockRestore();
      sign.mockRestore();
      generalPool.mockRestore();
      rlsPool.mockRestore();
      await Promise.all([general.end(), dedicated.end()]);
    }
  }, 20_000);

  it('verifies new PDF classification, original attachment and readback in the import transaction', async () => {
    const file = { fileId: randomUUID(), contactId: legacyContact, sizeBytes: 10 };
    const snapshot = '2026-01-03';
    await db.begin(async (tx) => {
      await requireClinicalFileLedger(tx, true);
      await recordImportedClinicalPdfs(tx, [file], snapshot, doctor);
    });
    await db.begin('read only', (tx) => assertClinicalPdfReadback(tx, [file], snapshot));
    expect(await db`select b2_file_key from public.files where id=${file.fileId}`).toEqual([
      { b2_file_key: clinicalPdfKey(file.fileId, snapshot) },
    ]);
    const invalid = { ...file, fileId: randomUUID() };
    await expect(
      db.begin((tx) => recordImportedClinicalPdfs(tx, [invalid], 'invalid-snapshot', doctor)),
    ).rejects.toThrow('classification or original attachment readback failed');
    expect(await db`select id from public.files where id=${invalid.fileId}`).toEqual([]);
    expect(
      await db`select file_id from public.attachment_links where file_id=${invalid.fileId}`,
    ).toEqual([]);
    expect(
      await db`select file_id from clinic_cutover.legacy_clinical_files where file_id=${invalid.fileId}`,
    ).toEqual([]);
  });

  it('rejects retired clinical contacts before upload and serializes retirement with classification', async () => {
    const contactId = randomUUID();
    const fileId = randomUUID();
    const snapshot = '2026-01-04';
    const file = { fileId, contactId, sizeBytes: 1 };
    const batch = [{ ...file, bytes: new Uint8Array([0]) }];
    await db`insert into public.crm_contacts(id,org_id,deleted_at)
      values (${contactId},${legacyOrg},now())`;
    const restore = () => db`update public.crm_contacts set deleted_at=null where id=${contactId}`;
    const storage = {
      put: vi.fn(async (_key: string, bytes: Uint8Array, _type: string) => {
        probeSize = bytes.byteLength;
      }),
      head: vi.fn(async () => ({ size: probeSize, contentType: 'application/pdf' })),
      delete: vi.fn(async () => {}),
      getSignedUrl: vi.fn(
        async (key: string) => 'https://objects.invalid/' + key + '?signature=fixture',
      ),
    };
    let probeSize = 0;
    const request = vi.fn<typeof fetch>();
    await expect(
      db.begin((tx) => importClinicalPdfBatch(tx, batch, snapshot, doctor, storage, request)),
    ).rejects.toThrow('clinical contact is absent or retired');
    expect(storage.put).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();

    await restore();
    request.mockImplementationOnce(async () => {
      await db`update public.crm_contacts set deleted_at=now() where id=${contactId}`;
      return new Response(null, { status: 403 });
    });
    await expect(
      db.begin((tx) => importClinicalPdfBatch(tx, batch, snapshot, doctor, storage, request)),
    ).rejects.toThrow('clinical contact is absent or retired');
    expect(storage.put).toHaveBeenCalledOnce();
    expect(storage.put.mock.calls[0]![0]).not.toBe(clinicalPdfKey(fileId, snapshot));
    expect(storage.delete).toHaveBeenCalledWith(storage.put.mock.calls[0]![0]);

    await restore();
    const raced = await db.begin(async (retire) => {
      await retire`update public.crm_contacts set deleted_at=now() where id=${contactId}`;
      // Classification begins while retirement is uncommitted.
      const record = db
        .begin((tx) => recordImportedClinicalPdfs(tx, [file], snapshot, doctor))
        .then(
          () => 'unexpected success',
          (e: Error) => e.message,
        );
      const start = Date.now();
      while (
        !(
          await retire`select 1 from pg_stat_activity
        where pg_backend_pid()=any(pg_blocking_pids(pid)) and query like '%public.crm_contacts%'`
        ).length
      ) {
        if (Date.now() - start > 3000)
          throw new Error('Classification did not wait for retirement');
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return { record };
    });
    expect(await raced.record).toContain('clinical contact is absent or retired');
    expect(await db`select id from public.files where id=${fileId}`).toEqual([]);
    expect(
      await db`select file_id from clinic_cutover.legacy_clinical_files where file_id=${fileId}`,
    ).toEqual([]);

    await restore();
    await db.begin(async (writer) => {
      await assertActiveClinicalContacts(writer, [file], true);
      await expect(
        db.begin(async (retire) => {
          await retire`set local lock_timeout='150ms'`;
          await retire`update public.crm_contacts set deleted_at=now() where id=${contactId}`;
        }),
      ).rejects.toMatchObject({ code: '55P03' });
      await recordImportedClinicalPdfs(writer, [file], snapshot, doctor);
    });
    await db`update public.crm_contacts set deleted_at=now() where id=${contactId}`;
    await expect(
      db.begin('read only', (tx) => assertClinicalPdfReadback(tx, [file], snapshot)),
    ).rejects.toThrow('readback failed');

    // A prior incomplete upload can already have a link to a retired
    // contact. Calling the classifier directly must still refuse it.
    const staged = randomUUID();
    await db`insert into public.files(id,tenant_id,file_name,b2_file_key,content_type,size_bytes,category)
      values (${staged},${legacyOrg},${'Historia clínica - copia app BP ' + snapshot + '.pdf'},
        ${clinicalPdfKey(staged, snapshot)},'application/pdf',1,'attachment')`;
    await db`insert into public.attachment_links(org_id,file_id,object_type,object_id)
      values (${legacyOrg},${staged},'crm_contact',${contactId})`;
    const receipt = JSON.stringify([{ field: 'fileId', old: null, new: staged }]);
    await db`select clinic_cutover.classify_legacy_clinical_file(${legacyOrg},'crm_contact',${contactId}::uuid,
      'attachment.link',${receipt}::text::jsonb,'Importación app clínica BP (copia 04/01/2026)')`;
    expect(
      await db`select file_id from clinic_cutover.legacy_clinical_files where file_id=${staged}`,
    ).toEqual([]);
  }, 20_000);

  it('qualifies anonymous storage on the clinical attachment path before PDF uploads', async () => {
    const snapshot = '2026-01-05';
    const file = {
      fileId: randomUUID(),
      contactId: legacyContact,
      sizeBytes: 1,
      bytes: new Uint8Array([0]),
    };
    const actualKey = clinicalPdfKey(file.fileId, snapshot);
    const objects = new Map<string, number>();
    const storage = {
      put: vi.fn(async (key: string, bytes: Uint8Array, _type: string) => {
        objects.set(key, bytes.byteLength);
      }),
      head: vi.fn(async (key: string) => ({
        size: objects.get(key) ?? 0,
        contentType: 'application/pdf',
      })),
      delete: vi.fn(async (key: string) => {
        objects.delete(key);
      }),
      getSignedUrl: vi.fn(
        async (key: string) =>
          'https://bucket.storage.invalid/' +
          key.split('/').map(encodeURIComponent).join('/') +
          '?X-Amz-Signature=fixture',
      ),
    };
    const request = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const probe = decodeURIComponent(url.pathname.slice(1));
      expect(url.hostname).toBe('bucket.storage.invalid');
      expect(url.search).toBe('');
      expect(init).toMatchObject({ method: 'GET', credentials: 'omit', redirect: 'error' });
      expect(probe).toMatch(new RegExp('^' + legacyOrg + '/attachments/[^/]+/'));
      expect(probe.split('/').at(-1)).toBe(actualKey.split('/').at(-1));
      expect(probe).not.toBe(actualKey);
      expect(objects.has(probe)).toBe(true);
      return new Response(null, { status: 200 });
    });
    await expect(
      db.begin((tx) => importClinicalPdfBatch(tx, [file], snapshot, doctor, storage, request)),
    ).rejects.toThrow('did not deny anonymous access');
    expect(storage.put).toHaveBeenCalledOnce();
    expect(storage.delete).toHaveBeenCalledWith(storage.put.mock.calls[0]![0]);
    expect(await db`select id from public.files where id=${file.fileId}`).toEqual([]);

    request.mockClear().mockResolvedValueOnce(new Response(null, { status: 403 }));
    storage.put.mockClear();
    await db.begin((tx) => importClinicalPdfBatch(tx, [file], snapshot, doctor, storage, request));
    expect(storage.put.mock.calls.map(([key, _bytes, mime]) => [key === actualKey, mime])).toEqual([
      [false, 'application/pdf'],
      [true, 'application/pdf'],
    ]);
    expect([...objects.keys()]).toEqual([actualKey]);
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
      entries: [{ kind: 'purchase', reference: 'Item', date: '', amount: 1200 }],
      submit: true,
    };
    await submit(digitizer, id, 0, document);
    await expect(loadClinicWorkflows(scope(cashier), id)).rejects.toMatchObject({ status: 404 });
    await db`insert into clinic_workflow_case_access values (${org},${id},${cashier}),(${org},${id},${doctor})`;
    await db.begin(async (tx) => {
      await tx`set local role app_ledger`;
      await tx`select set_config('app.current_org_id',${org},true),set_config('app.current_profile_id',${cashier},true)`;
      expect(await tx`select public.clinic_workflow_case_body(${id}) as body`).toEqual([
        { body: null },
      ]);
      expect(
        await tx`update clinic_workflow_cases set body='{}' where id=${id} returning id`,
      ).toHaveLength(0);
    });
    const finance = await loadClinicWorkflows(scope(cashier), id);
    expect(finance.selected?.body).toMatchObject({
      record: { summary: '', occurredAt: '', stated: 1000, computed: 1200 },
    });
    await expect(
      submit(digitizer, id, 1, { type: 'reconcile', reason: 'paper verified' }),
    ).rejects.toThrow('historical-reconciliation');
    const key = randomUUID();
    const reconcile = { type: 'reconcile', reason: 'paper verified' };
    await submit(cashier, id, 1, reconcile, key);
    expect(await submit(cashier, id, 1, reconcile, key)).toMatchObject({ replayed: true });
    await expect(submit(doctor, id, 1, reconcile)).rejects.toThrow('historical-reconciliation');
    await db`update clinic_workflow_staff set reconcile_paper=false where org_id=${org} and profile_id=${cashier}`;
    await expect(loadClinicWorkflows(scope(cashier), id)).rejects.toMatchObject({ status: 404 });
    await submit(doctor, id, 1, {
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
  it('denies a direct case mutation in the route for an unrelated cashier', async () => {
    const auth = vi.spyOn(datasets, 'requireDataset').mockResolvedValue(scope(cashier));
    const owner = vi.spyOn(permissions, 'ownerFilter').mockResolvedValue(undefined);
    const target = new URL('https://hub.invalid/clinic/workflows?/save');
    const fields = new FormData();
    fields.set('caseId', visit);
    fields.set('requestId', randomUUID());
    fields.set('revision', '0');
    fields.set('command', 'schedule');
    fields.set('rowId', randomUUID());
    fields.set('at', '2027-01-01T12:00:00Z');
    const event = {
      request: sameOriginPost(target, fields),
      url: target,
      locals: {},
      setHeaders: () => {},
    } as unknown as Parameters<typeof clinicActions.save>[0];
    try {
      await expect(clinicActions.save(event)).rejects.toMatchObject({ status: 404 });
    } finally {
      auth.mockRestore();
      owner.mockRestore();
    }
  });

  it('resumes a verified draft once and leaves ambiguous and patientless drafts in the archive', async () => {
    const snapshot = randomUUID();
    const at = '2026-02-01T12:00:00Z';
    await db`insert into clinic_cutover.snapshots(org_id,id,source_cutoff,digest) values (${org},${snapshot},${at},repeat('b',64))`;
    await db`update crm_contacts set custom_fields='{"_import":{"source":"bp","table":"paciente","id":"original-patient"}}' where id=${patient}`;
    const source = [
      [
        'public.paciente',
        'original-patient',
        { tipo_documento: 'DNI', numero_documento: 'synthetic' },
      ],
      ['public.paciente', 'ambiguous-1', { tipo_documento: 'DNI', numero_documento: 'repeated' }],
      ['public.paciente', 'ambiguous-2', { tipo_documento: 'DNI', numero_documento: 'repeated' }],
      ...[
        ['linked', 'synthetic'],
        ['ambiguous', 'repeated'],
        ['blank', ''],
      ].map(
        ([key, doc]) =>
          [
            'public.consulta_borrador',
            key,
            {
              version_borrador: 7,
              contenido: {
                paciente: { tipo_documento: 'DNI', numero_documento: doc },
                consulta_clinica: { motivo_consulta: 'Synthetic continuation' },
              },
            },
          ] as const,
      ),
    ] as const;
    for (const [table, key, payload] of source)
      await db`
      insert into clinic_cutover.records values (${org},${snapshot},${table},${key},${JSON.stringify(payload)}::text::jsonb)`;
    for (const key of ['linked', 'ambiguous', 'blank'])
      await db`
      insert into clinic_cutover.draft_review_grants(org_id,profile_id,snapshot_id,source_key,may_continue)
      values (${org},${doctor},${snapshot},${key},true)`;
    const asDoctor = () =>
      db.begin(async (tx) => {
        await tx`set local role app_ledger`;
        await tx`select set_config('app.current_org_id',${org},true),set_config('app.current_profile_id',${doctor},true)`;
        expect(await tx`select draft_ref from public.clinic_resumable_drafts(null)`).toEqual([
          { draft_ref: 'linked' },
        ]);
        expect(
          (await tx`select public.clinic_resume_draft('ambiguous',${at},null) id`)[0]?.id,
        ).toBeNull();
        expect(
          (await tx`select public.clinic_resume_draft('blank',${at},null) id`)[0]?.id,
        ).toBeNull();
        return (await tx`select public.clinic_resume_draft('linked',${at},null) id`)[0]
          ?.id as string;
      });
    const id = await asDoctor();
    expect(id).toBeTruthy();
    expect(await asDoctor()).toBe(id);
    const resumed = await loadClinicWorkflows(scope(doctor), id);
    expect(resumed.selected?.body).toMatchObject({
      consultation: null,
      carriedDraft: { sourceVersion: '7', reason: 'Synthetic continuation' },
    });
    await db`update clinic_cutover.runtime_enablement set enabled=false where org_id=${org}`;
    await expect(loadClinicWorkflows(scope(doctor), id)).rejects.toMatchObject({ status: 404 });
    await db`update clinic_cutover.runtime_enablement set enabled=true where org_id=${org}`;
  });
  const syntheticNote = {
    at: '2020-04-05T12:00:00Z',
    reason: 'Synthetic consultation',
    history: '',
    retireHistory: false,
    examination: '',
    diagnosis: 'Synthetic diagnosis',
    treatmentPlan: '',
  };

  it('opens only the selected archived encounter under current case, patient and snapshot authority', async () => {
    const contact = randomUUID();
    const duplicate = randomUUID();
    const caseId = randomUUID();
    const snapshot = randomUUID();
    const newer = randomUUID();
    const marker = { _import: { source: 'bp', table: 'paciente', id: '151' } };
    await db`insert into crm_contacts(id,org_id,display_name,owner_id,custom_fields)
      values(${contact},${org},'Synthetic archive owner',${doctor},${JSON.stringify(marker)}::jsonb)`;
    await createWorkflow(scope(doctor), caseId, 'clinical', contact);
    await db`insert into public.clinic_workflow_case_access values (${org},${caseId},${cosmetic})`;
    await db`insert into clinic_cutover.snapshots(org_id,id,source_cutoff,digest) values
      (${org},${snapshot},'2026-12-18 12:00:00+00',${createHash('sha256').update(snapshot).digest('hex')}),
      (${org},${newer},'2026-12-19 12:00:00+00',${createHash('sha256').update(newer).digest('hex')})`;
    await db`insert into clinic_cutover.records(org_id,snapshot_id,source_table,source_key,payload) values
      (${org},${snapshot},'public.paciente','151','{"private":"Never rendered"}'),
      (${org},${snapshot},'public.historia_clinica','101','{"id_paciente":151,"codigo_carpeta":"H-000101","codigo_fisico":"Fixture folder","ubicacion_fisica":"Fixture shelf"}'),
      (${org},${snapshot},'public.consulta_clinica','190','{"id_paciente":151,"fecha_hora":"2026-12-18T08:00:00-05:00","motivo_consulta":"Fixture archived reason","id_medico":12}'),
      (${org},${snapshot},'public.consulta_clinica','199','{"id_paciente":152,"fecha_hora":"2026-12-18T18:00:00Z","motivo_consulta":"Other patient reason"}'),
      (${org},${snapshot},'public.control_clinico','410','{"id_consulta":190,"fecha_realizacion":"2026-12-18T12:30:00Z","estado":"REALIZADO","evolucion":"Fixture archived control","hallazgos":{"unexpected":"Malformed input must stay private"},"indicaciones":"Fixture archived instructions","proximo_control_sugerido":"2026-12-28"}'),
      (${org},${snapshot},'public.control_clinico','499','{"id_consulta":199,"fecha_realizacion":"2026-12-18T11:00:00Z","estado":"REALIZADO"}'),
      (${org},${snapshot},'public.diagnostico','20','{"id_consulta":190,"descripcion":"Fixture archived diagnosis","codigo_cie10":"Z00","observacion":"Fixture diagnosis note"}'),
      (${org},${snapshot},'public.diagnostico','21','{"id_consulta":199,"descripcion":"Other patient diagnosis"}'),
      (${org},${newer},'public.paciente','151','{}'),
      (${org},${newer},'public.diagnostico','20','{"id_consulta":190,"descripcion":"Newer snapshot diagnosis"}'),
      (${org},${snapshot},'public.examen_fisico','1','{"id_consulta":190,"examen_preferencial":"Fixture consultation examination","presion_sistolica":120,"presion_diastolica":80,"peso":62.40,"glucosa_ayunas":"Fixture lab wording","secret":"Never rendered measurement extra"}'),
      (${org},${snapshot},'public.examen_fisico','2','{"id_control":410,"examen_preferencial":"Fixture control examination","presion_sistolica":131,"peso":63.20,"hemoglobina":"Fixture control lab","tsh":{"bad":"Never rendered nested lab"}}'),
      (${org},${snapshot},'public.plan_trabajo','3','{"id_control":410,"observaciones":"Fixture archived plan observation"}'),
      (${org},${snapshot},'public.plan_trabajo','4','{"id_consulta":190}'),
      (${org},${snapshot},'public.plan_trabajo','5','{"id_control":499}'),
      (${org},${snapshot},'public.plan_tratamiento','61','{"id_plan":4,"id_tratamiento":81,"estado":"ACEPTADO","precio_referencia":427.15}'),
      (${org},${snapshot},'public.plan_tratamiento','62','{"id_plan":3,"id_tratamiento":82,"estado":"PENDIENTE"}'),
      (${org},${snapshot},'public.plan_tratamiento','63','{"id_plan":5,"id_tratamiento":83}'),
      (${org},${snapshot},'public.tratamiento','81','{"nombre":"Fixture consultation recommendation"}'),
      (${org},${snapshot},'public.tratamiento','82','{"nombre":"Fixture control recommendation"}'),
      (${org},${snapshot},'public.tratamiento','83','{"nombre":"Never rendered foreign treatment"}'),
      (${org},${newer},'public.tratamiento','81','{"nombre":"Never rendered newer catalogue name"}'),
      (${org},${snapshot},'public.tratamiento_realizado','111','{"id_control_realizacion":410,"id_plan_tratamiento":61,"numero_sesion":2,"fecha_hora_realizacion":"2026-12-18T12:32:00Z","observacion":"Fixture linked session","id_detalle_venta":834}'),
      (${org},${snapshot},'public.tratamiento_realizado','112','{"id_control_realizacion":410,"id_plan_tratamiento":63,"observacion":"Fixture unresolved session"}'),
      (${org},${snapshot},'public.tratamiento_realizado','113','{"id_control_realizacion":499,"id_plan_tratamiento":61,"observacion":"Never rendered foreign session"}'),
      (${org},${newer},'public.consulta_clinica','191','{"id_paciente":151,"fecha_hora":"2026-12-19T12:00:00Z","motivo_consulta":"Unapproved newer record"}')`;
    const history = async (profile: string, ownerFilter?: string) =>
      (await loadClinicWorkflows({ ...scope(profile), ownerFilter }, caseId, { view: 'cases' }))
        .importedHistory;
    expect(await history(doctor)).toBeNull();
    await db`insert into clinic_cutover.history_grants(org_id,contact_id,profile_id,snapshot_id,source_patient,approval_ref)
      values (${org},${contact},${doctor},${snapshot},'151','synthetic-reviewed-manifest')`;
    expect(await history(cosmetic)).toBeNull();
    await expect(history(cashier)).rejects.toMatchObject({ status: 404 });
    await expect(history(doctor, seller)).rejects.toMatchObject({ status: 404 });
    await expect(
      loadClinicWorkflows(scope(outside, other), caseId, { view: 'cases' }),
    ).rejects.toMatchObject({ status: 404 });
    const projected = await history(doctor, doctor);
    expect(projected?.folder).toEqual({
      code: 'H-000101',
      physicalCode: 'Fixture folder',
      location: 'Fixture shelf',
    });
    expect(projected?.events.map((event) => [event.reference, event.consultation])).toEqual([
      ['190', '190'],
      ['410', '190'],
    ]);
    expect(JSON.stringify(projected)).not.toContain('Never rendered');
    expect(projected?.canOpenDetail).toBe(false);
    const dataset = vi.spyOn(datasets, 'requireDataset').mockResolvedValue(scope(doctor));
    const owner = vi.spyOn(permissions, 'ownerFilter').mockResolvedValue(undefined);
    const loadUrl = async (url: URL, isDataRequest = false) =>
      (await loadWorkflowPage({
        url,
        locals: {},
        request: new Request(url),
        setHeaders: () => {},
        isDataRequest,
      } as unknown as Parameters<typeof loadWorkflowPage>[0])) as PageDataForArchive;
    const load = (entry?: string, print = false) => {
      const url = new URL(`https://hub.invalid/clinic/workflows?case=${caseId}`);
      if (entry) url.searchParams.set('archive', entry);
      if (print) url.searchParams.set('view', 'print');
      return loadUrl(url);
    };
    type PageDataForArchive = ComponentProps<typeof WorkflowPage>['data'];
    try {
      await expect(load('consultation:190')).rejects.toMatchObject({ status: 404 });
      const metadata = render(WorkflowPage, { data: await load(), form: null });
      try {
        expect(metadata.getByText('Fixture shelf')).toBeTruthy();
        expect(metadata.queryByRole('link', { name: 'Open archived entry 190' })).toBeNull();
      } finally {
        metadata.unmount();
      }
      await db`insert into clinic_cutover.history_narrative_grants
        values (${org},${contact},${doctor},${snapshot},'151','synthetic-reviewed-narrative')`;
      const original = await load();
      expect(original.archivedEncounter).toBeNull();
      const mounted = render(WorkflowPage, { data: original, form: null });
      const link = mounted.getByRole('link', { name: 'Open archived entry 190' });
      const archiveUrl = new URL(link.getAttribute('href')!, 'https://hub.invalid');
      try {
        expect(mounted.getByText('Fixture shelf')).toBeTruthy();
        expect(archiveUrl.searchParams.get('archive')).toBe('consultation:190');
        expect(link.getAttribute('data-sveltekit-preload-data')).toBe('off');
        expect(link.getAttribute('data-sveltekit-reload')).toBe('true');
        expect(mounted.container.textContent).not.toContain('Fixture archived reason');
        await expect(loadUrl(archiveUrl, true)).rejects.toMatchObject({ status: 404 });
        expect(
          await loadUrl(new URL(`/clinic/workflows?case=${caseId}`, archiveUrl), true),
        ).toMatchObject({ importedHistory: { canOpenDetail: true }, archivedEncounter: null });
        const archivedConsultation = await loadUrl(archiveUrl);
        expect(archivedConsultation.archivedEncounter?.measurements).toEqual({
          systolic: '120',
          diastolic: '80',
          weight: '62.40',
          fasting_glucose: 'Fixture lab wording',
        });
        expect(archivedConsultation.archivedEncounter?.recommendations).toEqual([
          { reference: '61', label: 'Fixture consultation recommendation', estado: 'ACEPTADO' },
        ]);
        expect(archivedConsultation.archivedEncounter?.performed).toEqual([]);
        expect(JSON.stringify(archivedConsultation.archivedEncounter)).not.toContain('427.15');
        await mounted.rerender({ data: archivedConsultation, form: null });
        const back = mounted.getByRole('link', { name: 'Back to clinic case' });
        expect(back.getAttribute('data-sveltekit-reload')).toBe('true');
        expect(back.getAttribute('data-sveltekit-preload-data')).toBe('off');
        expect(mounted.getByText('62.40')).toBeTruthy();
        expect(
          within(mounted.getByRole('region', { name: 'Archived examination results' })).getByText(
            'Fixture lab wording',
          ),
        ).toBeTruthy();
        expect(mounted.getByText('Fixture consultation recommendation')).toBeTruthy();
        for (const text of [
          'Fixture archived reason',
          'Fixture archived diagnosis',
          'Fixture diagnosis note',
          'Fixture consultation examination',
        ])
          expect(mounted.container.textContent).toContain(text);
        for (const text of [
          'Newer snapshot diagnosis',
          'Other patient diagnosis',
          'Fixture control examination',
          'Never rendered',
        ])
          expect(mounted.container.textContent).not.toContain(text);
        expect(mounted.container.querySelector('form')).toBeNull();
        const archivedControl = await load('control:410');
        expect(JSON.stringify(archivedControl)).not.toContain('Malformed input must stay private');
        expect(archivedControl.archivedEncounter?.measurements).toEqual({
          weight: '63.20',
          hemoglobin: 'Fixture control lab',
        });
        expect(archivedControl.archivedEncounter?.recommendations).toEqual([
          { reference: '62', label: 'Fixture control recommendation', estado: 'PENDIENTE' },
        ]);
        expect(archivedControl.archivedEncounter?.performed).toEqual([
          {
            reference: '111',
            recommendation: '61',
            label: 'Fixture consultation recommendation',
            session: '2',
            occurred: '2026-12-18T12:32:00Z',
            observation: 'Fixture linked session',
          },
          {
            reference: '112',
            recommendation: null,
            label: null,
            session: null,
            occurred: null,
            observation: 'Fixture unresolved session',
          },
        ]);
        const archivedPayload = JSON.stringify(archivedControl.archivedEncounter);
        expect(archivedPayload).not.toContain('Never rendered');
        expect(archivedPayload).not.toContain('id_detalle_venta');
        await mounted.rerender({ data: archivedControl, form: null });
        for (const text of [
          'Fixture archived control',
          'Fixture archived instructions',
          'Fixture control examination',
          'Fixture archived plan observation',
          '2026-12-28',
        ])
          expect(mounted.container.textContent).toContain(text);
        expect(mounted.container.textContent).not.toContain('Fixture archived diagnosis');
        expect(
          within(mounted.getByRole('region', { name: 'Archived examination results' })).getByText(
            'Fixture control lab',
          ),
        ).toBeTruthy();
        expect(mounted.getByText('Fixture linked session')).toBeTruthy();
        expect(mounted.container.querySelector('form')).toBeNull();
        for (const unsupported of ['infinity', '-infinity', '10000-01-01']) {
          await db`update clinic_cutover.records set payload=jsonb_set(payload,
            '{proximo_control_sugerido}',to_jsonb(${unsupported}::date))
            where org_id=${org} and snapshot_id=${snapshot}
              and source_table='public.control_clinico' and source_key='410'`;
          const preserved = await load('control:410');
          expect(preserved.archivedEncounter?.narrative.proximo_control_sugerido).toBeUndefined();
          await mounted.rerender({ data: preserved, form: null });
          expect(mounted.container.textContent).toContain('Fixture archived control');
          expect(mounted.container.textContent).toContain('Fixture control examination');
          expect(mounted.queryByText('Suggested next control date')).toBeNull();
        }
        // A cached document conceals the content before the browser can restore it.
        window.dispatchEvent(new Event('pagehide'));
        expect(mounted.container.querySelector('article')?.hidden).toBe(true);
        await mounted.rerender({ data: original, form: null });
        expect(mounted.container.textContent).not.toContain('Fixture control examination');
      } finally {
        mounted.unmount();
      }

      for (const entry of [
        'consultation:199',
        'control:499',
        'consultation:191',
        'control:190',
        'consultation:abc',
      ])
        await expect(load(entry)).rejects.toMatchObject({ status: 404 });
      await expect(load('consultation:190', true)).rejects.toMatchObject({ status: 404 });
      for (const denied of [scope(cosmetic), scope(cashier), scope(outside, other)]) {
        dataset.mockResolvedValue(denied);
        await expect(load('consultation:190')).rejects.toMatchObject({ status: 404 });
      }
      await db`insert into clinic_cutover.history_grants(org_id,contact_id,profile_id,snapshot_id,source_patient,approval_ref)
        values (${org},${contact},${cosmetic},${snapshot},'151','synthetic-metadata')`;
      await db`insert into clinic_cutover.history_narrative_grants
        values (${org},${contact},${cosmetic},${snapshot},'151','synthetic-narrative')`;
      await db`delete from clinic_workflow_case_access where org_id=${org}
        and case_id=${caseId} and profile_id=${cosmetic}`;
      dataset.mockResolvedValue(scope(cosmetic));
      await expect(load('consultation:190')).rejects.toMatchObject({ status: 404 });
      dataset.mockResolvedValue(scope(doctor));
      owner.mockResolvedValue(seller);
      await expect(load('consultation:190')).rejects.toMatchObject({ status: 404 });
      owner.mockResolvedValue(undefined);
      await db`insert into crm_contacts(id,org_id,display_name,custom_fields)
        values(${duplicate},${org},'Synthetic duplicate',${JSON.stringify(marker)}::jsonb)`;
      expect(await history(doctor)).toBeNull();
      await expect(load('consultation:190')).rejects.toMatchObject({ status: 404 });
      await db`update crm_contacts set deleted_at=now() where id=${duplicate}`;
      expect(await history(doctor)).toEqual({ ...projected, canOpenDetail: true });
      await db`update clinic_cutover.history_grants set snapshot_id=${newer}
        where org_id=${org} and contact_id=${contact} and profile_id=${doctor}`;
      expect((await history(doctor))?.events.map((event) => event.reference)).toEqual(['191']);
      await expect(load('consultation:191')).rejects.toMatchObject({ status: 404 });
      await db`update clinic_cutover.history_grants set snapshot_id=${snapshot}
        where org_id=${org} and contact_id=${contact} and profile_id=${doctor}`;
      await db`delete from clinic_cutover.history_narrative_grants
        where org_id=${org} and contact_id=${contact} and profile_id=${doctor} and snapshot_id=${snapshot}`;
      expect(await history(doctor)).toEqual(projected);
      // The URL was rendered while narrative access was valid. Opening that
      // same document after revocation must consult the now-current grant.
      await expect(loadUrl(archiveUrl)).rejects.toMatchObject({ status: 404 });
      await expect(load('control:410')).rejects.toMatchObject({ status: 404 });
      await db`delete from clinic_cutover.history_grants where org_id=${org} and contact_id=${contact}`;
      expect(await history(doctor)).toBeNull();
      await expect(load('control:410')).rejects.toMatchObject({ status: 404 });
    } finally {
      dataset.mockRestore();
      owner.mockRestore();
    }

    await expect(
      db.begin(async (tx) => {
        await tx`set local role app_ledger`;
        return tx`select payload from clinic_cutover.records`;
      }),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('projects archived antecedents by actual visit order and fresh scope, with retirement and provenance', async () => {
    const contact = randomUUID();
    const caseId = randomUUID();
    const snapshot = randomUUID();
    const foreignSnapshot = randomUUID();
    await db`insert into crm_contacts(id,org_id,display_name,owner_id,custom_fields)
      values(${contact},${org},'Synthetic longitudinal owner',${doctor},
        '{"_import":{"source":"bp","table":"paciente","id":"911"}}')`;
    await createWorkflow(scope(doctor), caseId, 'clinical', contact);
    await db`insert into clinic_cutover.snapshots(org_id,id,source_cutoff,digest) values
      (${org},${snapshot},'2026-12-21 19:00:00+00',${createHash('sha256').update(snapshot).digest('hex')}),
      (${other},${foreignSnapshot},'2026-12-21 19:00:00+00',${createHash('sha256').update(foreignSnapshot).digest('hex')})`;
    await db`insert into clinic_cutover.records(org_id,snapshot_id,source_table,source_key,payload) values
      (${org},${snapshot},'public.paciente','911','{}'),
      (${org},${snapshot},'public.historia_clinica','123','{"id_paciente":911,"codigo_fisico":"Longitudinal folder"}'),
      (${org},${snapshot},'public.consulta_clinica','2','{"id_paciente":911,"fecha_hora":"2026-12-20T10:00:00-05:00"}'),
      (${org},${snapshot},'public.consulta_clinica','10','{"id_paciente":911,"fecha_hora":"2026-12-20T15:00:00Z"}'),
      (${org},${snapshot},'public.consulta_clinica','11','{"id_paciente":911,"fecha_hora":"2026-12-20T18:00:00Z"}'),
      (${org},${snapshot},'public.consulta_clinica','12','{"id_paciente":911}'),
      (${org},${snapshot},'public.consulta_clinica','13','{"id_paciente":912,"fecha_hora":"2026-12-20T10:00:00Z"}'),
      (${org},${snapshot},'public.control_clinico','99','{"id_consulta":2,"fecha_realizacion":"2026-12-20T15:00:00Z","estado":"REALIZADO"}'),
      (${org},${snapshot},'public.control_clinico','100','{"id_consulta":2,"fecha_programada":"2026-12-20T15:00:00Z","estado":"PROGRAMADO"}'),
      (${org},${snapshot},'public.antecedente_clinico','200','{"id_consulta":2,"alcohol":"Recorded alcohol","consumo_agua":0.50,"medicacion_actual":"First medication"}'),
      (${org},${snapshot},'public.antecedente_clinico','210','{"id_consulta":10,"alcohol":"","medicacion_actual":"","campos_retirados":["alergias","medicacion_actual"]}'),
      (${org},${snapshot},'public.antecedente_clinico','211','{"id_consulta":11,"alcohol":"Later alcohol","medicacion_actual":"Reintroduced medication"}'),
      (${org},${snapshot},'public.antecedente_clinico','212','{"id_consulta":12,"tabaco":"Undated smoking note"}'),
      (${org},${snapshot},'public.antecedente_clinico','213','{"id_consulta":13,"tabaco":"Other patient note"}'),
      (${org},${snapshot},'public.antecedente_alergia','220','{"id_antecedente":200,"sustancia":"Synthetic allergen","reaccion":"Recorded reaction","unlisted":"Private extra"}'),
      (${org},${snapshot},'public.antecedente_sustancia','221','{"id_antecedente":200,"nombre_sustancia":"Synthetic substance","cantidad":0.25}'),
      (${org},${snapshot},'public.antecedente_alimentario','222','{"id_antecedente":200,"tipo_habito":"Synthetic habit"}'),
      (${org},${snapshot},'public.antecedente_hospitalizacion','223','{"id_antecedente":210,"motivo":"Synthetic stay","fecha_inicio":"2024-01-01","fecha_fin":"infinity"}'),
      (${other},${foreignSnapshot},'public.antecedente_hospitalizacion','223','{"id_antecedente":200,"motivo":"Foreign tenant stay"}')`;
    await db`insert into clinic_cutover.history_grants(org_id,contact_id,profile_id,snapshot_id,source_patient,approval_ref)
      values (${org},${contact},${doctor},${snapshot},'911','synthetic-reviewed-metadata')`;
    const dataset = vi.spyOn(datasets, 'requireDataset').mockResolvedValue(scope(doctor));
    const owner = vi.spyOn(permissions, 'ownerFilter').mockResolvedValue(undefined);
    const load = async (entry?: string, isDataRequest = false) => {
      const url = new URL(`https://hub.invalid/clinic/workflows?case=${caseId}`);
      if (entry) url.searchParams.set('archive', entry);
      return (await loadWorkflowPage({
        url,
        locals: {},
        request: new Request(url),
        setHeaders: () => {},
        isDataRequest,
      } as unknown as Parameters<typeof loadWorkflowPage>[0])) as ComponentProps<
        typeof WorkflowPage
      >['data'];
    };
    try {
      await expect(load('control:99')).rejects.toMatchObject({ status: 404 });
      expect(JSON.stringify(await load())).not.toContain('Recorded alcohol');
      await db`insert into clinic_cutover.history_narrative_grants
        values (${org},${contact},${doctor},${snapshot},'911','synthetic-reviewed-narrative')`;

      expect((await load('consultation:2')).archivedEncounter?.antecedents).toEqual([
        { field: 'alcohol', reference: '2', value: 'Recorded alcohol', retired: false, rows: null },
        {
          field: 'alergias',
          reference: '2',
          value: null,
          retired: false,
          rows: [{ sustancia: 'Synthetic allergen', reaccion: 'Recorded reaction' }],
        },
        {
          field: 'alimentarios',
          reference: '2',
          value: null,
          retired: false,
          rows: [{ tipo_habito: 'Synthetic habit' }],
        },
        { field: 'consumo_agua', reference: '2', value: '0.50', retired: false, rows: null },
        {
          field: 'medicacion_actual',
          reference: '2',
          value: 'First medication',
          retired: false,
          rows: null,
        },
        {
          field: 'sustancias',
          reference: '2',
          value: null,
          retired: false,
          rows: [{ nombre_sustancia: 'Synthetic substance', cantidad: '0.25' }],
        },
      ]);
      const first = (await load('consultation:2')).archivedEncounter!;
      expect(first.firstConsultation).toBe(true);
      expect(first.antecedentChanges).toContain('medicacion_actual');
      expect(first.priorAntecedents).toEqual([]);

      await db`insert into clinic_cutover.records(org_id,snapshot_id,source_table,source_key,payload) values
        (${org},${snapshot},'public.antecedente_sustancia','230','{"id_antecedente":200,"nombre_sustancia":"Another item"}'),
        (${org},${snapshot},'public.antecedente_sustancia','231','{"id_antecedente":210,"nombre_sustancia":"Another item"}'),
        (${org},${snapshot},'public.antecedente_sustancia','232','{"id_antecedente":210,"nombre_sustancia":"Synthetic substance","cantidad":0.250}'),
        (${org},${snapshot},'public.control_clinico','98','{"id_consulta":2,"fecha_realizacion":"2026-12-20T15:00:00Z","estado":"REALIZADO"}'),
        (${org},${snapshot},'public.control_clinico','101','{"id_consulta":2,"fecha_realizacion":"2026-12-20T15:00:00Z","estado":"REALIZADO"}'),
        (${org},${snapshot},'public.examen_fisico','301','{"id_consulta":2,"peso":60.50,"presion_sistolica":120,"presion_diastolica":80,"hemoglobina":"Previous lab"}'),
        (${org},${snapshot},'public.examen_fisico','302','{"id_consulta":10,"talla":1.70,"peso":61.50}'),
        (${org},${snapshot},'public.examen_fisico','303','{"id_consulta":11,"peso":63.50,"hemoglobina":"Later lab"}'),
        (${org},${snapshot},'public.examen_fisico','304','{"id_consulta":12,"peso":59.40}'),
        (${org},${snapshot},'public.examen_fisico','305','{"id_control":98,"peso":61.90,"creatinina":"Earlier control lab"}'),
        (${org},${snapshot},'public.examen_fisico','306','{"id_control":99,"peso":62.40,"presion_sistolica":130,"hemoglobina":""}'),
        (${org},${snapshot},'public.examen_fisico','307','{"id_control":100,"peso":90.90,"creatinina":"Scheduled control lab"}'),
        (${org},${snapshot},'public.examen_fisico','308','{"id_control":101,"peso":70.10,"creatinina":"Higher same-time control lab"}'),
        (${org},${snapshot},'public.examen_fisico','309','{"id_consulta":13,"t3":"Another patient exam"}'),
        (${other},${foreignSnapshot},'public.examen_fisico','306','{"id_control":99,"peso":99.60,"hdl":"Another tenant exam"}')`;

      const comparison = await load('consultation:10');
      expect(comparison.archivedEncounter).toMatchObject({
        firstConsultation: false,
        antecedentChanges: ['alergias', 'hospitalizaciones', 'medicacion_actual'],
        priorAntecedents: [
          {
            field: 'alergias',
            reference: '2',
            rows: [{ sustancia: 'Synthetic allergen', reaccion: 'Recorded reaction' }],
          },
          { field: 'medicacion_actual', reference: '2', value: 'First medication' },
        ],
      });
      expect(comparison.archivedEncounter?.latestMeasurements.weight).toMatchObject({
        value: '61.50',
        kind: 'consultation',
        reference: '10',
      });
      expect(comparison.archivedEncounter?.latestMeasurements.creatinine).toBeUndefined();
      const comparedPage = render(WorkflowPage, { data: comparison, form: null });
      try {
        expect(comparedPage.getAllByText('Changed at this consultation')).toHaveLength(3);
        expect(comparedPage.getAllByText('Previous recorded state')).toHaveLength(2);
        expect(comparedPage.getByText('First medication')).toBeTruthy();
        expect(comparedPage.getByText('Synthetic allergen')).toBeTruthy();
      } finally {
        comparedPage.unmount();
      }
      await db`insert into clinic_cutover.records(org_id,snapshot_id,source_table,source_key,payload)
        values (${org},${snapshot},'public.antecedente_sustancia','233','{"id_antecedente":210,"nombre_sustancia":"Another item"}')`;
      expect((await load('consultation:10')).archivedEncounter?.antecedentChanges).toContain(
        'sustancias',
      );
      await db`delete from clinic_cutover.records where org_id=${org} and snapshot_id=${snapshot}
        and source_table='public.antecedente_sustancia' and source_key='233'`;

      const control = await load('control:99');
      expect(control.archivedEncounter).toMatchObject({
        antecedentChanges: [],
        priorAntecedents: [],
        firstConsultation: false,
        latestMeasurements: {
          weight: {
            value: '62.40',
            kind: 'control',
            reference: '99',
            at: '2026-12-20T15:00:00+00:00',
          },
          systolic: { value: '120', kind: 'consultation', reference: '2' },
          diastolic: { value: '80', kind: 'consultation', reference: '2' },
          hemoglobin: { value: 'Previous lab', kind: 'consultation', reference: '2' },
          creatinine: { value: 'Earlier control lab', kind: 'control', reference: '98' },
        },
      });
      expect(JSON.stringify(control.archivedEncounter?.latestMeasurements)).not.toMatch(
        /Higher same-time|Later lab|Scheduled control|Another patient|Another tenant/,
      );
      expect((await load('control:100')).archivedEncounter?.latestMeasurements).toEqual({});
      expect((await load('consultation:12')).archivedEncounter?.latestMeasurements).toEqual({
        weight: { value: '59.40', kind: 'consultation', reference: '12', at: null },
      });

      await db`insert into clinic_cutover.records(org_id,snapshot_id,source_table,source_key,payload)
        values (${org},${snapshot},'public.examen_fisico','310','{"id_consulta":2,"peso":54.30}')`;
      const ambiguousExam = await load('control:99');
      expect(ambiguousExam.archivedEncounter?.latestMeasurements).toEqual({});
      expect(ambiguousExam.archivedEncounter?.measurements).toMatchObject({ weight: '62.40' });
      await db`delete from clinic_cutover.records where org_id=${org} and snapshot_id=${snapshot}
        and source_table='public.examen_fisico' and source_key='310'`;

      const antecedents = control.archivedEncounter?.antecedents ?? [];
      expect(antecedents.find((row) => row.field === 'alcohol')).toMatchObject({
        reference: '2',
        value: 'Recorded alcohol',
      });
      expect(antecedents.find((row) => row.field === 'alergias')).toEqual({
        field: 'alergias',
        reference: '10',
        value: null,
        retired: true,
        rows: null,
      });
      expect(antecedents.find((row) => row.field === 'medicacion_actual')).toMatchObject({
        reference: '10',
        retired: true,
        value: null,
      });
      expect(antecedents.find((row) => row.field === 'hospitalizaciones')?.rows).toEqual([
        { motivo: 'Synthetic stay', fecha_inicio: '2024-01-01' },
      ]);
      expect(JSON.stringify(antecedents)).not.toMatch(
        /Foreign tenant|Other patient|Later alcohol|First medication/,
      );
      expect((await load('consultation:11')).archivedEncounter?.antecedents).toContainEqual({
        field: 'medicacion_actual',
        reference: '11',
        retired: false,
        value: 'Reintroduced medication',
        rows: null,
      });
      expect((await load('consultation:12')).archivedEncounter?.antecedents).toEqual([
        {
          field: 'tabaco',
          reference: '12',
          retired: false,
          value: 'Undated smoking note',
          rows: null,
        },
      ]);
      expect((await load('control:100')).archivedEncounter?.antecedents).toEqual([]);

      await db`insert into clinic_cutover.records(org_id,snapshot_id,source_table,source_key,payload)
        values (${org},${snapshot},'public.antecedente_clinico','214','{"id_consulta":10,"alcohol":"Ambiguous"}')`;
      expect((await load('control:99')).archivedEncounter?.antecedents).toEqual([]);
      await db`delete from clinic_cutover.records where org_id=${org} and snapshot_id=${snapshot}
        and source_table='public.antecedente_clinico' and source_key='214'`;

      // These four labels are nullable in the recovered source schema.
      await db`insert into clinic_cutover.records(org_id,snapshot_id,source_table,source_key,payload) values
        (${org},${snapshot},'public.antecedente_alergia','224','{"id_antecedente":211,"sustancia":null,"reaccion":"New reaction","gravedad":"LEVE"}'),
        (${org},${snapshot},'public.antecedente_sustancia','225','{"id_antecedente":211,"nombre_sustancia":null,"tipo_sustancia":"DROGA","cantidad":2.50}'),
        (${org},${snapshot},'public.antecedente_alimentario','226','{"id_antecedente":211,"tipo_habito":null,"observacion":"New dietary observation"}'),
        (${org},${snapshot},'public.antecedente_alimentario','227','{"id_antecedente":211,"tipo_habito":null,"staff_only":"Unlisted child field"}'),
        (${org},${snapshot},'public.antecedente_hospitalizacion','228','{"id_antecedente":211,"motivo":null,"centro":"New facility","fecha_inicio":"2024-12-09"}'),
        (${org},${snapshot},'public.antecedente_alergia','229','{"id_antecedente":213,"sustancia":null,"observacion":"Other patient group"}'),
        (${other},${foreignSnapshot},'public.antecedente_alimentario','226','{"id_antecedente":211,"observacion":"Other tenant group"}')`;
      const newerConsultation = await load('consultation:11');
      const groups = newerConsultation.archivedEncounter?.antecedents.filter((row) => row.rows);
      expect.soft(groups?.map(({ field, reference, rows }) => [field, reference, rows])).toEqual([
        ['alergias', '11', [{ reaccion: 'New reaction', gravedad: 'LEVE' }]],
        ['alimentarios', '11', [{ observacion: 'New dietary observation' }, {}]],
        ['hospitalizaciones', '11', [{ centro: 'New facility', fecha_inicio: '2024-12-09' }]],
        ['sustancias', '11', [{ tipo_sustancia: 'DROGA', cantidad: '2.50' }]],
      ]);
      expect(JSON.stringify(newerConsultation)).not.toMatch(
        /Other patient group|Other tenant group|Unlisted child field/,
      );
      const newerPage = render(WorkflowPage, { data: newerConsultation, form: null });
      try {
        expect(newerPage.getByText('New dietary observation')).toBeTruthy();
        expect(newerPage.getByText('This source entry has no readable details.')).toBeTruthy();
        const previousSections = newerPage.getAllByText('Previous recorded state');
        expect(
          previousSections.some((heading) =>
            heading.parentElement?.textContent?.includes('Synthetic habit'),
          ),
        ).toBe(true);
        expect(newerPage.getAllByText('Synthetic habit')).toHaveLength(1);
      } finally {
        newerPage.unmount();
      }

      await db`insert into public.clinic_workflow_case_access values (${org},${caseId},${cosmetic})`;
      await db`insert into clinic_cutover.history_grants(org_id,contact_id,profile_id,snapshot_id,source_patient,approval_ref)
        values (${org},${contact},${cosmetic},${snapshot},'911','synthetic-other-clinician')`;
      dataset.mockResolvedValue(scope(cosmetic));
      try {
        expect((await load()).importedHistory?.folder?.physicalCode).toBe('Longitudinal folder');
        await expect(load('control:99')).rejects.toMatchObject({ status: 404 });
      } finally {
        dataset.mockResolvedValue(scope(doctor));
      }
      await db`update clinic_workflow_staff set role='cashier' where org_id=${org} and profile_id=${doctor}`;
      try {
        await expect(load('control:99')).rejects.toMatchObject({ status: 404 });
      } finally {
        await db`update clinic_workflow_staff set role='doctor' where org_id=${org} and profile_id=${doctor}`;
      }

      const nextSnapshot = randomUUID();
      await db`insert into clinic_cutover.snapshots(org_id,id,source_cutoff,digest) values
        (${org},${nextSnapshot},'2026-12-22 19:00:00+00',${createHash('sha256').update(nextSnapshot).digest('hex')})`;
      await db`insert into clinic_cutover.records(org_id,snapshot_id,source_table,source_key,payload) values
        (${org},${nextSnapshot},'public.paciente','911','{}'),
        (${org},${nextSnapshot},'public.historia_clinica','123','{"id_paciente":911,"codigo_fisico":"New snapshot folder"}'),
        (${org},${nextSnapshot},'public.consulta_clinica','3','{"id_paciente":911,"fecha_hora":"2026-12-20T10:00:00-05:00"}'),
        (${org},${nextSnapshot},'public.antecedente_clinico','211','{"id_consulta":3,"alcohol":"Alternate snapshot history"}'),
        (${org},${nextSnapshot},'public.antecedente_alimentario','226','{"id_antecedente":211,"observacion":"Alternate snapshot group"}'),
        (${org},${nextSnapshot},'public.examen_fisico','306','{"id_control":99,"peso":55.10,"creatinina":"Replacement snapshot lab"}'),
        (${org},${nextSnapshot},'public.control_clinico','99','{"id_consulta":3,"fecha_realizacion":"2026-12-20T15:00:00Z","estado":"REALIZADO"}')`;
      const actualArchive = imported.readArchivedEncounter;
      const archiveRead = vi
        .spyOn(imported, 'readArchivedEncounter')
        .mockImplementationOnce(async (...args) => {
          const archive = await actualArchive(...args);
          // Commit the new metadata-only grant on another PostgreSQL connection
          // after the archive read finishes, while the real loader is still in flight.
          await db`update clinic_cutover.history_grants set snapshot_id=${nextSnapshot}
          where org_id=${org} and contact_id=${contact} and profile_id=${doctor}`;
          return archive;
        });
      try {
        const raced = await load('control:99');
        expect(archiveRead).toHaveBeenCalledTimes(1);
        expect.soft(raced.importedHistory?.snapshotAt).toBe(raced.archivedEncounter?.snapshotAt);
        expect(raced.archivedEncounter?.event.consultation).toBe('2');
        expect(JSON.stringify(raced)).not.toMatch(
          /Alternate snapshot history|Alternate snapshot group/,
        );
        const racePage = render(WorkflowPage, { data: raced, form: null });
        try {
          expect.soft(racePage.queryByText('New snapshot folder')).toBeNull();
          expect.soft(racePage.queryByText('Longitudinal folder')).toBeTruthy();
          expect
            .soft(racePage.queryByRole('link', { name: 'Open archived consultation 2' }))
            .toBeTruthy();
          expect(racePage.queryByRole('link', { name: 'Open archived consultation 3' })).toBeNull();
        } finally {
          racePage.unmount();
        }
        const metadata = await load();
        expect(metadata.importedHistory).toMatchObject({
          canOpenDetail: false,
          folder: { physicalCode: 'New snapshot folder' },
        });
        await expect(load('control:99')).rejects.toMatchObject({ status: 404 });
        await db`insert into clinic_cutover.history_narrative_grants
          values (${org},${contact},${doctor},${nextSnapshot},'911','synthetic-next-narrative')`;
        const next = await load('control:99');
        expect(next.archivedEncounter?.event.consultation).toBe('3');
        expect(next.importedHistory).toMatchObject({
          snapshotAt: next.archivedEncounter?.snapshotAt,
          folder: { physicalCode: 'New snapshot folder' },
        });
        expect(JSON.stringify(next.archivedEncounter)).toContain('Alternate snapshot group');
        expect(next.archivedEncounter?.latestMeasurements.creatinine).toMatchObject({
          value: 'Replacement snapshot lab',
          reference: '99',
        });
        expect(JSON.stringify(next.archivedEncounter)).not.toContain('Recorded alcohol');
      } finally {
        archiveRead.mockRestore();
        await db`update clinic_cutover.history_grants set snapshot_id=${snapshot}
          where org_id=${org} and contact_id=${contact} and profile_id=${doctor}`;
      }

      const mounted = render(WorkflowPage, { data: control, form: null });
      try {
        expect(mounted.getByText('Longitudinal folder')).toBeTruthy();
        expect(mounted.getByText('Recorded alcohol')).toBeTruthy();
        expect(
          mounted.getByRole('heading', { name: 'Latest recorded measurements as of this visit' }),
        ).toBeTruthy();
        const asOf = within(
          mounted.getByRole('region', { name: 'Latest recorded measurements as of this visit' }),
        );
        expect(asOf.getByText('Earlier control lab')).toBeTruthy();
        expect(asOf.getByText('62.40 kg')).toBeTruthy();
        expect(mounted.getAllByText('Retired in the source record')).toHaveLength(2);
        const parent = mounted.getByRole('link', { name: 'Open archived consultation 2' });
        expect(parent.getAttribute('data-sveltekit-preload-data')).toBe('off');
        expect(parent.getAttribute('data-sveltekit-reload')).toBe('true');
        const parentEntry = new URL(
          parent.getAttribute('href')!,
          'https://hub.invalid',
        ).searchParams.get('archive')!;
        expect(parentEntry).toBe('consultation:2');
        expect((await load(parentEntry)).archivedEncounter?.event.reference).toBe('2');
        await expect(load(parentEntry, true)).rejects.toMatchObject({ status: 404 });
        await db`delete from clinic_cutover.history_narrative_grants where org_id=${org} and snapshot_id=${snapshot}`;
        await expect(load(parentEntry)).rejects.toMatchObject({ status: 404 });
      } finally {
        mounted.unmount();
      }
    } finally {
      owner.mockRestore();
      dataset.mockRestore();
    }
  });

  it('prepares one approved archived control and records its bound audit receipt before display', async () => {
    const contact = randomUUID();
    const caseId = randomUUID();
    const snapshot = randomUUID();
    const replacement = randomUUID();
    const grantId = randomUUID();
    const grant2 = randomUUID();
    const scheduledGrant = randomUUID();
    const requestId = randomUUID();
    await db`insert into crm_contacts(id,org_id,display_name,owner_id,custom_fields) values
      (${contact},${org},'Live contact label',${doctor},'{"_import":{"source":"bp","table":"paciente","id":"551"}}')`;
    await createWorkflow(scope(doctor), caseId, 'clinical', contact);
    await db`insert into clinic_cutover.snapshots(org_id,id,source_cutoff,digest) values
      (${org},${snapshot},'2026-12-25 19:00:00+00',${createHash('sha256').update(snapshot).digest('hex')}),
      (${org},${replacement},'2026-12-26 19:00:00+00',${createHash('sha256').update(replacement).digest('hex')})`;
    await db`insert into clinic_cutover.records(org_id,snapshot_id,source_table,source_key,payload) values
      (${org},${snapshot},'public.paciente','551','{"nombres":"Source patient","apellidos":"Fixture","tipo_documento":"OTRO","numero_documento":"SYN-551","private":"Patient canary"}'),
      (${org},${snapshot},'public.historia_clinica','552','{"id_paciente":551,"codigo_carpeta":"H-000552","codigo_fisico":"Fixture old label"}'),
      (${org},${snapshot},'public.medico','88','{"nombres":"Source practitioner","apellidos":"Fixture","tipo_profesional":"MEDICO","colegiatura":"SYN-88","private":"Practitioner canary"}'),
      (${org},${snapshot},'public.consulta_clinica','12','{"id_paciente":551,"fecha_hora":"2026-12-20T13:00:00Z","motivo_consulta":"Other visit detail"}'),
      (${org},${snapshot},'public.control_clinico','14','{"id_consulta":12,"id_medico":88,"fecha_realizacion":"2026-12-21T14:00:00Z","estado":"REALIZADO","motivo_control":"Selected control detail"}'),
      (${org},${snapshot},'public.control_clinico','15','{"id_consulta":12,"id_medico":88,"fecha_realizacion":"2026-12-21T15:00:00Z","estado":"REALIZADO","motivo_control":"Sibling control detail"}'),
      (${org},${snapshot},'public.control_clinico','16','{"id_consulta":12,"id_medico":88,"fecha_programada":"2026-12-23T14:00:00Z","estado":"PROGRAMADO"}'),
      (${org},${snapshot},'public.examen_fisico','117','{"id_control":14,"peso":61.20}'),
      (${org},${replacement},'public.paciente','551','{"nombres":"Replacement patient","apellidos":"Fixture"}'),
      (${org},${replacement},'public.consulta_clinica','12','{"id_paciente":551}'),
      (${org},${replacement},'public.control_clinico','14','{"id_consulta":12,"id_medico":88,"fecha_realizacion":"2026-12-21T14:00:00Z","estado":"REALIZADO"}')`;
    await db`insert into clinic_cutover.history_grants(org_id,contact_id,profile_id,snapshot_id,source_patient,approval_ref)
      values (${org},${contact},${doctor},${snapshot},'551','synthetic-history')`;
    await db`insert into clinic_cutover.history_narrative_grants
      values (${org},${contact},${doctor},${snapshot},'551','synthetic-narrative')`;
    const [staff] =
      await db`select print_documents from clinic_workflow_staff where org_id=${org} and profile_id=${doctor}`;
    await db`update clinic_workflow_staff set print_documents=true where org_id=${org} and profile_id=${doctor}`;
    const dataset = vi.spyOn(datasets, 'requireDataset').mockResolvedValue(scope(doctor));
    const owner = vi.spyOn(permissions, 'ownerFilter').mockResolvedValue(undefined);
    const endpoint = (reference = '14') =>
      new URL(
        `https://hub.invalid/clinic/workflows?/prepareArchiveFiling&case=${caseId}&archive=control:${reference}`,
      );
    const load = async () => {
      const url = endpoint();
      return (await loadWorkflowPage({
        url,
        locals: {},
        request: new Request(url),
        setHeaders: () => {},
        isDataRequest: false,
      } as unknown as Parameters<typeof loadWorkflowPage>[0])) as ComponentProps<
        typeof WorkflowPage
      >['data'];
    };
    const prepare = (
      approval = grantId,
      reference = '14',
      origin = 'https://hub.invalid',
      id = requestId,
    ) => {
      const url = endpoint(reference);
      const fields = new FormData();
      fields.set('approval', approval);
      fields.set('requestId', id);
      const request = new Request(url, { method: 'POST', body: fields });
      // Happy DOM owns the Origin header. Simulate the browser fetch-site signal.
      request.headers.set('sec-fetch-site', origin === url.origin ? 'same-origin' : 'cross-site');
      return clinicActions.prepareArchiveFiling({
        url,
        locals: {},
        setHeaders: () => {},
        request,
      } as unknown as Parameters<typeof clinicActions.prepareArchiveFiling>[0]);
    };
    const count = async () => {
      const [row] =
        await db`select count(*)::int count from clinic_cutover.control_filing_receipts where case_id=${caseId}`;
      return row.count;
    };

    try {
      expect((await load()).archiveFilingOffer).toBeNull();
      await expect(prepare()).rejects.toMatchObject({ status: 404 });
      await db`insert into clinic_cutover.control_filing_grants
        values (${grantId},${org},${caseId},${contact},${doctor},${snapshot},'551','14','synthetic-print-approval'),
          (${grant2},${org},${caseId},${contact},${doctor},${snapshot},'551','15','synthetic-sibling-approval'),
          (${scheduledGrant},${org},${caseId},${contact},${doctor},${snapshot},'551','16','synthetic-schedule-approval')`;
      expect((await load()).archiveFilingOffer).toBe(grantId);
      await expect(prepare(scheduledGrant, '16')).rejects.toMatchObject({ status: 404 });
      await db`update clinic_cutover.records set payload=payload-'colegiatura'
        where org_id=${org} and snapshot_id=${snapshot} and source_table='public.medico' and source_key='88'`;
      expect((await load()).archiveFilingOffer).toBeNull();
      await expect(prepare()).rejects.toMatchObject({ status: 404 });
      await db`update clinic_cutover.records set payload=payload || '{"colegiatura":"SYN-88"}'::jsonb
        where org_id=${org} and snapshot_id=${snapshot} and source_table='public.medico' and source_key='88'`;
      await expect(prepare(grantId, '14', 'https://another.invalid')).rejects.toMatchObject({
        status: 403,
      });
      owner.mockResolvedValue(seller);
      await expect(prepare()).rejects.toMatchObject({ status: 404 });
      owner.mockResolvedValue(undefined);
      dataset.mockResolvedValue(scope(outside, other));
      await expect(prepare()).rejects.toMatchObject({ status: 404 });
      dataset.mockResolvedValue(scope(doctor));
      await db`update clinic_workflow_staff set print_documents=false where org_id=${org} and profile_id=${doctor}`;
      await expect(prepare()).rejects.toMatchObject({ status: 404 });
      await db`update clinic_workflow_staff set print_documents=true where org_id=${org} and profile_id=${doctor}`;
      expect(await count()).toBe(0);
      const offerPage = render(WorkflowPage, { data: await load(), form: null });
      try {
        const control = offerPage.getByRole('button', { name: 'Prepare control filing record' });
        expect(control.closest('form')?.getAttribute('action')).toContain('archive=control%3A14');
        expect(offerPage.queryByText('Source practitioner Fixture')).toBeNull();
      } finally {
        offerPage.unmount();
      }

      const [prepared, replay] = await Promise.all([prepare(), prepare()]);
      expect(prepared).toEqual(replay);
      expect(prepared).toMatchObject({
        archiveFiling: {
          grantId,
          requestId,
          caseId,
          patient: { nombres: 'Source patient', numero_documento: 'SYN-551' },
          practitioner: { nombres: 'Source practitioner', colegiatura: 'SYN-88' },
          folder: { code: 'H-000552' },
          encounter: {
            event: { kind: 'control', reference: '14', consultation: '12' },
            measurements: { weight: '61.20' },
          },
        },
      });
      expect(JSON.stringify(prepared)).not.toMatch(
        /canary|Other visit detail|Sibling control detail|Replacement patient/,
      );
      expect(await count()).toBe(1);
      const [receipt] = await db`select grant_id,case_id,snapshot_id,control_ref,approval_ref,
        octet_length(content_digest) digest_length from clinic_cutover.control_filing_receipts where case_id=${caseId}`;
      expect(receipt).toMatchObject({
        grant_id: grantId,
        case_id: caseId,
        snapshot_id: snapshot,
        control_ref: '14',
        approval_ref: 'synthetic-print-approval',
        digest_length: 32,
      });
      await expect(prepare(grant2, '15')).rejects.toMatchObject({ status: 404 });
      await db`update clinic_cutover.records set payload=payload || '{"motivo_control":"Changed control detail"}'::jsonb
        where org_id=${org} and snapshot_id=${snapshot} and source_table='public.control_clinico' and source_key='14'`;
      await expect(prepare()).rejects.toMatchObject({ status: 404 });
      await db`update clinic_cutover.records set payload=payload || '{"motivo_control":"Selected control detail"}'::jsonb
        where org_id=${org} and snapshot_id=${snapshot} and source_table='public.control_clinico' and source_key='14'`;
      const page = render(WorkflowPage, {
        data: await load(),
        form: prepared as ComponentProps<typeof WorkflowPage>['form'],
      });
      try {
        expect(page.getByRole('heading', { name: 'Control filing preparation' })).toBeTruthy();
        expect(page.getByText('Source practitioner Fixture')).toBeTruthy();
        expect(page.getByText('Selected control detail')).toBeTruthy();
        expect(page.queryByRole('button', { name: 'Print' })).toBeNull();
      } finally {
        page.unmount();
      }
      await db`update clinic_cutover.history_grants set snapshot_id=${replacement}
        where org_id=${org} and contact_id=${contact} and profile_id=${doctor}`;
      await expect(prepare()).rejects.toMatchObject({ status: 404 });
      await db`update clinic_cutover.history_grants set snapshot_id=${snapshot}
        where org_id=${org} and contact_id=${contact} and profile_id=${doctor}`;
      await db`delete from clinic_cutover.history_narrative_grants where org_id=${org} and contact_id=${contact}`;
      await expect(prepare()).rejects.toMatchObject({ status: 404 });
      expect(await count()).toBe(1);
    } finally {
      await db`update clinic_workflow_staff set print_documents=${staff.print_documents} where org_id=${org} and profile_id=${doctor}`;
      owner.mockRestore();
      dataset.mockRestore();
    }
  });

  it('serializes commercial receipt recovery and rejects a discarded request without changing the sale', async () => {
    const origin = randomUUID();
    const deal = randomUUID();
    await createWorkflow(scope(doctor), origin, 'clinical', patient);
    await submit(doctor, origin, 0, { type: 'consultation', note: syntheticNote, finish: true });
    await createWorkflow(scope(doctor), deal, 'commercial', patient, origin);
    await db`insert into clinic_workflow_case_access values (${org},${deal},${seller})`;
    const offer = { type: 'offer', id: randomUUID(), product, kind: 'catalogue' };
    const first = randomUUID();
    expect(await lookupCommercialWorkflowRequest(scope(seller), deal, first)).toEqual({
      committed: false,
    });
    await expect(
      lookupCommercialWorkflowRequest(scope(outside, other), deal, first, true),
    ).rejects.toMatchObject({ status: 404 });
    expect(await lookupCommercialWorkflowRequest(scope(seller), deal, first, true)).toEqual({
      committed: false,
      discarded: true,
    });
    await expect(submit(seller, deal, 0, offer, first)).rejects.toThrow('request-discarded');
    expect(await lookupCommercialWorkflowRequest(scope(seller), deal, first, true)).toEqual({
      committed: false,
      discarded: true,
    });
    expect((await loadClinicWorkflows(scope(seller), deal)).selected?.revision).toBe(0);
    const second = randomUUID();
    expect(await submit(seller, deal, 0, offer, second)).toEqual({ replayed: false });
    expect(await lookupCommercialWorkflowRequest(scope(seller), deal, second, true)).toEqual({
      committed: true,
    });
    const third = randomUUID();
    const [decision, save] = await Promise.allSettled([
      lookupCommercialWorkflowRequest(scope(seller), deal, third, true),
      submit(seller, deal, 1, { ...offer, id: randomUUID() }, third),
    ]);
    expect(decision.status).toBe('fulfilled');
    expect(decision).toMatchObject({ value: { committed: save.status === 'fulfilled' } });
    const [evidence] = await db`select
      (select count(*)::int from clinic_commercial_discards where case_id=${deal} and request_id=${third}) discarded,
      (select count(*)::int from clinic_workflow_revisions where case_id=${deal} and request_id=${third}) committed`;
    expect(evidence).toEqual(
      save.status === 'fulfilled' ? { committed: 1, discarded: 0 } : { committed: 0, discarded: 1 },
    );
    if (save.status === 'rejected') expect(save.reason.message).toBe('request-discarded');
  });

  it('prints a selected completed control with its stable audit reference and omits unrelated sections', async () => {
    const visit = randomUUID();
    const pending = randomUUID();
    const completed = randomUUID();
    const future = new Date(Date.now() + 86400_000).toISOString();
    await createWorkflow(scope(doctor), visit, 'clinical', patient);
    await submit(doctor, visit, 0, { type: 'consultation', note: syntheticNote, finish: true });
    await submit(doctor, visit, 1, { type: 'schedule', id: pending, at: future });
    await submit(doctor, visit, 2, { type: 'schedule', id: completed, at: future });
    await submit(doctor, visit, 3, {
      type: 'complete',
      id: completed,
      at: new Date(Date.now() - 5000).toISOString(),
      evolution: 'Synthetic completed control',
      examination: '',
      treatmentPlan: '',
    });
    await db`update clinic_workflow_staff set print_documents=true where org_id=${org} and profile_id=${doctor}`;
    const dataset = vi.spyOn(datasets, 'requireDataset').mockResolvedValue(scope(doctor));
    const owner = vi.spyOn(permissions, 'ownerFilter').mockResolvedValue(undefined);
    try {
      const url = new URL(
        `https://hub.invalid/clinic/workflows?case=${visit}&view=print&document=control&entry=1`,
      );
      const data = await loadWorkflowPage({
        url,
        locals: {},
        request: new Request(url),
        setHeaders: () => {},
      } as unknown as Parameters<typeof loadWorkflowPage>[0]);
      const mounted = render(WorkflowPage, {
        data: data as ComponentProps<typeof WorkflowPage>['data'],
        form: null,
      });
      try {
        const document = mounted.container.querySelector('#clinic-workflow-document')!;
        expect(document.textContent).toContain('Synthetic completed control');
        expect(document.textContent).not.toContain(syntheticNote.diagnosis);
        const form = new FormData(document.querySelector('form')!);
        const action = new URL('https://hub.invalid/clinic/workflows?/authorizePrint');
        expect(
          await clinicActions.authorizePrint({
            url: action,
            locals: {},
            setHeaders: () => {},
            request: sameOriginPost(action, form),
          } as unknown as Parameters<typeof clinicActions.authorizePrint>[0]),
        ).toEqual({ printable: true });
        const requestId = String(form.get('requestId'));
        expect(
          await db`select clinical_control_key,entry_number from clinic_print_requests where case_id=${visit}`,
        ).toEqual([{ clinical_control_key: completed, entry_number: 1 }]);
        await expect(
          recordClinicPrint(scope(doctor), visit, 4, requestId, { variant: 'case', entry: 0 }),
        ).rejects.toThrow('request-conflict');
        await expect(
          recordClinicPrint(scope(doctor), visit, 4, randomUUID(), {
            variant: 'control',
            entry: 0,
          }),
        ).rejects.toMatchObject({ status: 404 });
        await expect(
          recordClinicPrint(scope(outside, other), visit, 4, randomUUID(), {
            variant: 'control',
            entry: 1,
          }),
        ).rejects.toMatchObject({ status: 404 });
      } finally {
        mounted.unmount();
      }
    } finally {
      dataset.mockRestore();
      owner.mockRestore();
      await db`update clinic_workflow_staff set print_documents=false where org_id=${org} and profile_id=${doctor}`;
    }
  });

  it('hands a typed consultation to one admitted doctor and only closes that arrival on signed save', async () => {
    const contact = randomUUID();
    const nextContact = randomUUID();
    const clinician = randomUUID();
    const first = randomUUID();
    const control = randomUUID();
    const followUp = randomUUID();
    await db`insert into profiles values (${clinician})`;
    await db`insert into organization_members values (${org},${clinician})`;
    await db`insert into clinic_workflow_staff(org_id,profile_id,role) values (${org},${clinician},'doctor')`;
    await db`insert into clinic_reception_staff values (${org},${assistant})`;
    await db`insert into crm_contacts(id,org_id,display_name,owner_id) values
      (${contact},${org},'Synthetic consultation arrival',${doctor}),
      (${nextContact},${org},'Synthetic control arrival',${doctor})`;
    const reception = { ...scope(assistant), ownerOnly: false };
    expect(await registerArrival(reception, first, contact, 'consultation')).toBe(true);
    expect(await closeArrival(reception, first, 'attended')).toBe(false);
    expect(await registerArrival(reception, randomUUID(), contact, 'control')).toBe(false);
    expect(await registerArrival(reception, first, contact, 'control')).toBe(false);
    expect(await registerArrival(reception, control, nextContact, 'control')).toBe(true);
    const waiting = () => loadClinicWorkflows(scope(doctor), null, { view: 'cases' });
    expect((await waiting()).arrivals).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: first, visitKind: 'consultation' }),
        expect.objectContaining({ id: control, visitKind: 'control' }),
      ]),
    );
    expect((await loadClinicWorkflows(scope(cashier), null, { view: 'cases' })).arrivals).toEqual(
      [],
    );
    await expect(openConsultationArrival(scope(cashier), first)).rejects.toMatchObject({
      status: 404,
    });
    await expect(openConsultationArrival(scope(doctor), control)).rejects.toMatchObject({
      status: 404,
    });
    await expect(
      openConsultationArrival({ ...scope(doctor), ownerFilter: clinician }, first),
    ).rejects.toMatchObject({ status: 404 });
    const [caseId, replay] = await Promise.all([
      openConsultationArrival(scope(doctor), first),
      openConsultationArrival(scope(doctor), first),
    ]);
    expect(replay).toBe(caseId);
    await expect(openConsultationArrival(scope(clinician), first)).rejects.toMatchObject({
      status: 404,
    });
    expect(
      (await loadClinicWorkflows(scope(clinician), null, { view: 'cases' })).arrivals.map(
        (row) => row.id,
      ),
    ).not.toContain(first);
    const note = { ...syntheticNote, at: new Date().toISOString() };
    await submit(doctor, caseId, 0, { type: 'consultation', note, finish: false });
    expect((await waiting()).arrivals.map((row) => row.id)).toContain(first);
    const requestId = randomUUID();
    await submit(doctor, caseId, 1, { type: 'consultation', note, finish: true }, requestId);
    expect((await loadReception(reception, '')).arrivals).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: first, status: 'attended' }),
        expect.objectContaining({ id: control, status: 'waiting' }),
      ]),
    );
    expect(await registerArrival(reception, followUp, contact, 'consultation')).toBe(true);
    expect(
      await submit(doctor, caseId, 1, { type: 'consultation', note, finish: true }, requestId),
    ).toEqual({ replayed: true });
    expect((await waiting()).arrivals.map((row) => row.id)).toContain(followUp);
  });
  function sendConsultationSave(caseId: string, requestId: string, at: string) {
    const url = new URL('https://hub.invalid/clinic/workflows?/save');
    const fields = new URLSearchParams({
      caseId,
      requestId,
      revision: '0',
      command: 'consultation',
      finish: 'true',
      at,
      visitReason: syntheticNote.reason,
      diagnosis: syntheticNote.diagnosis,
    });
    return clinicActions.save({
      url,
      locals: {},
      setHeaders: () => {},
      request: sameOriginPost(url, fields),
    } as unknown as Parameters<typeof clinicActions.save>[0]);
  }

  async function consultationArrivalFixture() {
    const contact = randomUUID();
    const arrival = randomUUID();
    await db`insert into clinic_reception_staff values (${org},${assistant}) on conflict do nothing`;
    await db`insert into crm_contacts(id,org_id,display_name,owner_id)
      values (${contact},${org},'Synthetic consultation signing',${doctor})`;
    const reception = { ...scope(assistant), ownerOnly: false };
    const physician = { ...scope(doctor), ownerFilter: doctor };
    expect(await registerArrival(reception, arrival, contact, 'consultation')).toBe(true);
    const caseId = await openConsultationArrival(physician, arrival);
    const [days] = await db<{ today: string; yesterday: string }[]>`select
      clinic_day::text today,(clinic_day-1)::text yesterday from clinic_arrivals
      where org_id=${org} and id=${arrival}`;
    return { contact, arrival, caseId, reception, physician, ...days };
  }

  it.each([
    'withdrawn arrival',
    'prior-day arrival',
    'encounter just before Lima midnight',
  ] as const)(
    'rejects a linked consultation save for %s without committing the revision or receipt',
    async (scenario) => {
      const fixture = await consultationArrivalFixture();
      const { arrival, caseId, reception, physician, today, yesterday } = fixture;
      const key = randomUUID();
      if (scenario === 'withdrawn arrival')
        expect(await closeArrival(reception, arrival, 'withdrawn')).toBe(true);
      if (scenario === 'prior-day arrival') {
        await db`update clinic_arrivals set clinic_day=clinic_day-1,arrived_at=arrived_at-interval '1 day'
          where org_id=${org} and id=${arrival}`;
      }
      const at = scenario === 'withdrawn arrival' ? `${today}T00:00` : `${yesterday}T23:59:59`;
      const dataset = vi.spyOn(datasets, 'requireDataset').mockResolvedValue(physician);
      const owner = vi.spyOn(permissions, 'ownerFilter').mockResolvedValue(doctor);
      try {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          expect(await sendConsultationSave(caseId, key, at)).toMatchObject({
            status: 409,
            data: { rejected: 'consultation-arrival' },
          });
        }
        expect((await loadClinicWorkflows(physician, caseId)).selected).toMatchObject({
          revision: 0,
          body: { consultation: null },
        });
        expect(
          await db`select 1 from clinic_workflow_revisions where org_id=${org} and case_id=${caseId}`,
        ).toEqual([]);
        expect(
          await db`select status,closed_by from clinic_arrivals where org_id=${org} and id=${arrival}`,
        ).toEqual([
          scenario === 'withdrawn arrival'
            ? { status: 'withdrawn', closed_by: assistant }
            : { status: 'waiting', closed_by: null },
        ]);
      } finally {
        dataset.mockRestore();
        owner.mockRestore();
      }
    },
  );

  it('commits at Lima midnight, replays without closing a later arrival, and preserves standalone backdating', async () => {
    const { contact, arrival, caseId, reception, physician, today, yesterday } =
      await consultationArrivalFixture();
    const dataset = vi.spyOn(datasets, 'requireDataset').mockResolvedValue(physician);
    const owner = vi.spyOn(permissions, 'ownerFilter').mockResolvedValue(doctor);
    try {
      const key = randomUUID();
      const at = `${today}T00:00`;
      expect(await sendConsultationSave(caseId, key, at)).toEqual({ saved: true, replayed: false });
      const next = randomUUID();
      expect(await registerArrival(reception, next, contact, 'consultation')).toBe(true);
      expect(await sendConsultationSave(caseId, key, at)).toEqual({ saved: true, replayed: true });
      const standalone = randomUUID();
      await createWorkflow(physician, standalone, 'clinical', contact);
      expect(await sendConsultationSave(standalone, randomUUID(), `${yesterday}T23:59:59`)).toEqual(
        { saved: true, replayed: false },
      );
      for (const visit of [caseId, standalone]) {
        expect((await loadClinicWorkflows(physician, visit)).selected).toMatchObject({
          revision: 1,
          body: { consultation: { finalized: true } },
        });
      }
      expect(
        await db`select id,status,closed_by from clinic_arrivals where org_id=${org} and id in (${arrival},${next})`,
      ).toEqual(
        expect.arrayContaining([
          { id: arrival, status: 'attended', closed_by: doctor },
          { id: next, status: 'waiting', closed_by: null },
        ]),
      );
      expect(
        await db`select revision from clinic_workflow_revisions where org_id=${org} and case_id=${caseId}`,
      ).toEqual([{ revision: 1 }]);
    } finally {
      dataset.mockRestore();
      owner.mockRestore();
    }
  });

  it('serializes a real consultation save behind the withdrawal of its exact arrival', async () => {
    const { arrival, caseId, physician, today } = await consultationArrivalFixture();
    const dataset = vi.spyOn(datasets, 'requireDataset').mockResolvedValue(physician);
    const owner = vi.spyOn(permissions, 'ownerFilter').mockResolvedValue(doctor);
    let saving: ReturnType<typeof sendConsultationSave> | undefined;
    try {
      await db.begin(async (tx) => {
        const [withdrawer] = await tx<{ pid: number }[]>`select pg_backend_pid() pid`;
        await tx`select set_config('app.current_org_id',${org},true),
          set_config('app.current_profile_id',${assistant},true)`;
        await tx`set local role app_ledger`;
        expect(
          await tx`update clinic_arrivals set status='withdrawn',closed_at=now(),closed_by=${assistant}
          where org_id=${org} and id=${arrival} and status='waiting' returning status`,
        ).toEqual([{ status: 'withdrawn' }]);
        saving = sendConsultationSave(caseId, randomUUID(), `${today}T00:00`);
        await vi.waitFor(async () => {
          const [result] = await db<
            { blocked: boolean }[]
          >`select exists(select from pg_stat_activity
            where datname=current_database()
              and ${withdrawer.pid}=any(pg_blocking_pids(pid))
              and query like '%clinic_settle_consultation_arrival%') blocked`;
          expect(result.blocked).toBe(true);
        });
      });
      expect(await saving).toMatchObject({
        status: 409,
        data: { rejected: 'consultation-arrival' },
      });
      expect(
        await db`select revision from clinic_workflow_cases where org_id=${org} and id=${caseId}`,
      ).toEqual([{ revision: 0 }]);
      expect(
        await db`select 1 from clinic_workflow_revisions where org_id=${org} and case_id=${caseId}`,
      ).toEqual([]);
      expect(
        await db`select status from clinic_arrivals where org_id=${org} and id=${arrival}`,
      ).toEqual([{ status: 'withdrawn' }]);
    } finally {
      await saving?.catch(() => {});
      dataset.mockRestore();
      owner.mockRestore();
    }
  });

  it('evaluates the Lima day at settlement across the UTC instant of local midnight', async () => {
    const [cutoff] = await db`select
      clinic_cutover.consultation_day_matches('2026-12-25','2026-12-26 04:59:59.999999+00','2026-12-26 04:59:59.999999+00') before_midnight,
      clinic_cutover.consultation_day_matches('2026-12-25','2026-12-26 04:59:59.999999+00','2026-12-26 05:00:00+00') stale_at_settlement,
      clinic_cutover.consultation_day_matches('2026-12-26','2026-12-26 04:59:59.999999+00','2026-12-26 05:00:00+00') backdated_encounter,
      clinic_cutover.consultation_day_matches('2026-12-26','2026-12-26 05:00:00+00','2026-12-26 05:00:00+00') new_day`;
    expect(cutoff).toEqual({
      before_midnight: true,
      stale_at_settlement: false,
      backdated_encounter: false,
      new_day: true,
    });
  });

  it('selects a scheduled control for a waiting patient and commits its arrival only with the matching save', async () => {
    const reception = { ...scope(assistant), ownerOnly: false };
    const contact = randomUUID();
    const unrelated = randomUUID();
    const caseId = randomUUID();
    const wrongCase = randomUUID();
    const first = randomUUID();
    const second = randomUUID();
    const atDesk = randomUUID();
    await db`insert into clinic_reception_staff values (${org},${assistant}) on conflict do nothing`;
    await db`insert into crm_contacts(id,org_id,display_name,owner_id) values
      (${contact},${org},'Synthetic waiting control',${doctor}),
      (${unrelated},${org},'Synthetic unrelated control',${doctor})`;
    await createWorkflow(scope(doctor), caseId, 'clinical', contact);
    await createWorkflow(scope(doctor), wrongCase, 'clinical', unrelated);
    for (const id of [caseId, wrongCase])
      await submit(doctor, id, 0, { type: 'consultation', note: syntheticNote, finish: true });
    await registerArrival(reception, atDesk, contact, 'control');
    const queue = { view: 'cases' as const, controlArrival: { id: atDesk } };
    expect((await loadClinicWorkflows(scope(doctor), null, queue)).controlHandoff?.choices).toEqual(
      [expect.objectContaining({ caseId, controlId: null })],
    );
    await expect(loadClinicWorkflows(scope(cashier), null, queue)).rejects.toMatchObject({
      status: 404,
    });
    await expect(loadClinicWorkflows(scope(outside, other), null, queue)).rejects.toMatchObject({
      status: 404,
    });
    const scheduled = new Date(Date.now() + 86400_000).toISOString();
    await submit(doctor, caseId, 1, { type: 'schedule', id: first, at: scheduled });
    await submit(doctor, caseId, 2, { type: 'schedule', id: second, at: scheduled });
    await submit(doctor, wrongCase, 1, { type: 'schedule', id: first, at: scheduled });
    expect((await loadClinicWorkflows(scope(doctor), null, queue)).controlHandoff?.choices).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ caseId, controlId: first }),
        expect.objectContaining({ caseId, controlId: second }),
      ]),
    );
    await expect(loadClinicWorkflows(scope(doctor), wrongCase, queue)).rejects.toMatchObject({
      status: 404,
    });
    const note = {
      type: 'complete',
      id: first,
      arrivalId: atDesk,
      at: new Date().toISOString(),
      evolution: 'Synthetic completed control',
      examination: '',
      treatmentPlan: '',
    };
    await expect(submit(doctor, wrongCase, 2, note)).rejects.toThrow('control-arrival');
    expect((await loadClinicWorkflows(scope(doctor), wrongCase)).selected?.revision).toBe(2);
    expect(
      (await loadReception(reception, '')).arrivals.find((row) => row.id === atDesk)?.status,
    ).toBe('waiting');

    const dataset = vi.spyOn(datasets, 'requireDataset').mockResolvedValue(scope(doctor));
    const owner = vi.spyOn(permissions, 'ownerFilter').mockResolvedValue(doctor);
    const url = new URL(
      `https://hub.invalid/clinic/workflows?case=${caseId}&arrival=${atDesk}&control=${second}`,
    );
    try {
      const data = await loadWorkflowPage({
        url,
        locals: {},
        request: new Request(url),
        setHeaders: () => {},
      } as unknown as Parameters<typeof loadWorkflowPage>[0]);
      const mounted = render(WorkflowPage, {
        data: data as ComponentProps<typeof WorkflowPage>['data'],
        form: null,
      });
      try {
        const form = [...mounted.container.querySelectorAll<HTMLFormElement>('form')].find(
          (candidate) => new FormData(candidate).get('command') === 'complete',
        )!;
        const fields = new FormData(form);
        expect(fields.get('arrivalId')).toBe(atDesk);
        expect(fields.get('rowId')).toBe(second);
        expect(typeof fields.get('at')).toBe('string');
        expect(
          [...form.querySelectorAll<HTMLSelectElement>('select[name=rowId] option')].map(
            ({ value }) => value,
          ),
        ).toEqual([second]);
        fields.set('evolution', note.evolution);
        const post = new URL('https://hub.invalid/clinic/workflows?/save');
        const event = {
          url: post,
          locals: {},
          setHeaders: () => {},
          request: sameOriginPost(post, fields),
        } as unknown as Parameters<typeof clinicActions.save>[0];
        await expect(clinicActions.save(event)).rejects.toMatchObject({
          status: 303,
          location: `/clinic/workflows?case=${caseId}`,
        });
        expect(
          (await loadReception(reception, '')).arrivals.find((row) => row.id === atDesk)?.status,
        ).toBe('attended');
        expect(
          await db`select case_id,control_key,revision from clinic_cutover.control_arrivals where arrival_id=${atDesk}`,
        ).toEqual([{ case_id: caseId, control_key: second, revision: 4 }]);
        await expect(loadClinicWorkflows(scope(doctor), null, queue)).rejects.toMatchObject({
          status: 404,
        });
        const fresh = randomUUID();
        expect(await registerArrival(reception, fresh, contact, 'control')).toBe(true);
        const [retry] = await db.begin(async (tx) => {
          await tx`set local role app_ledger`;
          await tx`select set_config('app.current_org_id',${org},true),set_config('app.current_profile_id',${doctor},true)`;
          return tx`select public.clinic_finish_control_arrival(${fresh},${caseId},${second},4,${doctor}) attended`;
        });
        expect(retry.attended).toBe(false);
        expect(
          (await loadReception(reception, '')).arrivals.find((row) => row.id === fresh)?.status,
        ).toBe('waiting');
      } finally {
        mounted.unmount();
      }
    } finally {
      dataset.mockRestore();
      owner.mockRestore();
    }
  });
});
