import { createHash } from 'node:crypto';
import { error } from '@sveltejs/kit';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { CoreCtx } from '$server/auth/core-ctx';
import { withOrgCore, type CoreTx } from '$server/db/with-org-core';
import {
  clinicalCommand,
  clinicalState,
  clinicRole,
  evolveClinical,
  newClinical,
  reject,
} from './clinical';
import {
  balances,
  commercialCommand,
  commercialState,
  evolveCommercial,
  newCommercial,
} from './commercial';
import { evolveHistory, historyCommand, historyState, newHistory } from './history';
import {
  clinicWorkspaceAccess,
  readClinicCalendar,
  readControlHandoff,
  type ClinicWorkspace,
} from './worklists';
import type { VisitKind } from '../clinic-reception';
import { readArchivedEncounter, readImportedHistory } from './imported-history';

export const workflowDomain = z.enum(['clinical', 'historical', 'commercial']);
export type WorkflowDomain = z.infer<typeof workflowDomain>;
export type WorkflowScope = CoreCtx & { ownerFilter?: string };
const actorSchema = z.object({
  role: clinicRole,
  profile: z.uuid(),
  initialCosmetology: z.boolean(),
  printDocuments: z.boolean(),
  reconcilePaper: z.boolean(),
  handleCash: z.boolean(),
  cosmetologyProducts: z.array(z.uuid()),
});
const contents = z.discriminatedUnion('domain', [
  z.object({ domain: z.literal('clinical'), body: clinicalState }),
  z.object({ domain: z.literal('commercial'), body: commercialState }),
  z.object({ domain: z.literal('historical'), body: historyState }),
]);
type Contents = z.infer<typeof contents>;
type CaseRow = {
  id: string;
  contactId: string;
  name: string | null;
  origin: string | null;
  creator: string;
  revision: number;
  domain: string;
  body: unknown;
};

async function actorFor(tx: CoreTx, ctx: WorkflowScope) {
  if (!ctx.profileId) throw error(404, 'Not found');
  const [raw] =
    await tx.execute(sql`select role,profile_id::text profile,initial_cosmetology "initialCosmetology", print_documents "printDocuments", reconcile_paper "reconcilePaper", handle_cash "handleCash",
    to_jsonb(cosmetology_products) "cosmetologyProducts" from public.clinic_workflow_staff
    where org_id=${ctx.tenantId}::uuid and profile_id=${ctx.profileId}::uuid`);
  if (!raw) throw error(404, 'Not found');
  return actorSchema.parse(raw);
}

async function readCase(tx: CoreTx, ctx: WorkflowScope, id: string, lock = false) {
  const [row] =
    await tx.execute<CaseRow>(sql`select w.id,w.contact_id "contactId",c.display_name name,
    w.clinical_origin origin,w.creator,w.revision,w.domain,public.clinic_workflow_case_body(w.id) body
    from public.clinic_workflow_cases w join public.crm_contacts c on c.id=w.contact_id and c.org_id=w.org_id::text
    where w.org_id=${ctx.tenantId}::uuid and w.id=${id}::uuid and c.deleted_at is null
      and (${ctx.ownerFilter ?? null}::uuid is null or c.owner_id=${ctx.ownerFilter ?? null}::uuid)
    ${lock ? sql`for update of w` : sql``}`);
  if (!row || row.body == null) throw error(404, 'Not found');
  return { ...row, ...contents.parse(row) };
}

const priceSchema = z.object({
  product: z.uuid(),
  label: z.string(),
  unit: z.number().int(),
  requiresEvaluation: z.boolean(),
  performable: z.boolean(),
});
function canReadCash(actor: z.infer<typeof actorSchema>) {
  return actor.handleCash && (actor.role === 'cashier' || actor.role === 'commercial');
}

async function catalog(tx: CoreTx, ctx: WorkflowScope, role: z.infer<typeof clinicRole>) {
  if (role === 'doctor') {
    const prices = await tx.execute<{ product: string; label: string }>(
      sql`select product,label from public.clinic_workflow_clinical_catalogue()`,
    );
    return {
      // A recommendation uses a product and label only. No amounts reach this role.
      prices: Array.from(prices).map((price) => ({ ...price, unit: null })),
      options: [],
      discountRules: [],
      methods: [],
    };
  }
  const listed =
    await tx.execute(sql`select p.product_id product,f.name label,p.unit_cents unit,p.requires_evaluation "requiresEvaluation",p.performable
    from public.clinic_workflow_prices p join public.fin_products f on f.id=p.product_id and f.org_id=p.org_id::text
    where p.org_id=${ctx.tenantId}::uuid and p.starts_on<=(now() at time zone 'America/Lima')::date
      and (p.ends_before is null or p.ends_before>(now() at time zone 'America/Lima')::date)
      and f.active and not exists (select 1 from public.clinic_workflow_prices newer
        where newer.org_id=p.org_id and newer.product_id=p.product_id and newer.starts_on>p.starts_on
          and newer.starts_on<=(now() at time zone 'America/Lima')::date
          and (newer.ends_before is null or newer.ends_before>(now() at time zone 'America/Lima')::date))
    order by f.name,p.product_id`);
  const options = await tx.execute<{
    kind: string;
    key: string;
    label: string;
    maximumCents: number | null;
    maximumBasisPoints: number | null;
  }>(sql`select kind,key,label,max_discount_cents "maximumCents",max_discount_basis_points "maximumBasisPoints" from public.clinic_workflow_options
    where org_id=${ctx.tenantId}::uuid order by label,key`);
  return {
    prices: priceSchema.array().parse(Array.from(listed)),
    options: Array.from(options),
    discountRules: options.flatMap((o) =>
      o.kind === 'discount' && o.maximumCents !== null && o.maximumBasisPoints !== null
        ? [{ key: o.key, maximumCents: o.maximumCents, maximumBasisPoints: o.maximumBasisPoints }]
        : [],
    ),
    methods: options.filter((o) => o.kind === 'payment').map((o) => o.key),
  };
}

// TODO(handoff): Publish verified clinic role and case grants from the approved roster.
// Keep operational writes isolated until the case and financial handoffs in
// minion-meta/proposals/2026-12-21-clinic-cutover-parity.md are resolved.
export function loadClinicWorkflows(
  ctx: WorkflowScope,
  id: string | null,
  workspace?: ClinicWorkspace,
) {
  return withOrgCore(ctx, (tx) => readClinicWork(tx, ctx, id, workspace));
}

async function readClinicWork(
  tx: CoreTx,
  ctx: WorkflowScope,
  id: string | null,
  workspace?: ClinicWorkspace,
) {
  const actor = await actorFor(tx, ctx);
  const sections = clinicWorkspaceAccess(actor.role, actor.handleCash);
  const view = workspace?.view ?? 'cases';
  if (
    (view === 'controls' && !sections.calendar) ||
    (view === 'commercial' && !sections.commercial)
  )
    throw error(404, 'Not found');
  const list =
    view === 'controls'
      ? []
      : await tx.execute<{
          id: string;
          domain: WorkflowDomain;
          name: string | null;
          revision: number;
        }>(sql`
      select w.id,w.domain,c.display_name name,w.revision from public.clinic_workflow_cases w join public.crm_contacts c
        on c.id=w.contact_id and c.org_id=w.org_id::text where w.org_id=${ctx.tenantId}::uuid and c.deleted_at is null
        and (${ctx.ownerFilter ?? null}::uuid is null or c.owner_id=${ctx.ownerFilter ?? null}::uuid)
        ${view === 'commercial' ? sql`and w.domain='commercial'` : sql``}
      order by w.updated_at desc,w.id limit 100`);
  const paperChoices =
    actor.reconcilePaper && view === 'cases'
      ? await tx.execute<{
          id: string;
          contact_id: string;
          name: string | null;
          revision: number;
          record: unknown;
          reconciliation: string;
        }>(sql`
          select * from public.clinic_paper_finance_cases(${id}::uuid,${ctx.ownerFilter ?? null}::uuid)
        `)
      : [];
  const finance = paperChoices.find((paper) => paper.id === id);
  const selected = finance
    ? {
        id: finance.id,
        contactId: finance.contact_id,
        name: finance.name,
        creator: actor.profile,
        origin: null,
        revision: finance.revision,
        domain: 'historical' as const,
        body: historyState.parse({
          record: finance.record,
          reconciliation: finance.reconciliation,
          corrections: [],
        }),
      }
    : id
      ? await readCase(tx, ctx, id)
      : null;
  const available =
    selected?.domain === 'commercial'
      ? await catalog(tx, ctx, actor.role)
      : { prices: [], options: [] };
  const purchases =
    selected?.domain === 'clinical' && selected.body.consultation?.finalized
      ? Array.from(
          await tx.execute<{ sale_id: string; line_id: string; label: string }>(sql`
          select sale_id,line_id,label from public.clinic_workflow_purchase_choices(${selected.id}::uuid)
        `),
        )
      : [];
  // Archive detail and adjacent context share the statement's authorization snapshot.
  const archive =
    selected?.domain === 'clinical' && workspace?.archivedEntry
      ? await readArchivedEncounter(tx, selected.id, workspace.archivedEntry, ctx.ownerFilter)
      : null;
  return {
    actor,
    sections,
    controlHandoff: workspace?.controlArrival
      ? await readControlHandoff(tx, ctx, workspace.controlArrival, id)
      : null,
    arrivals:
      !id && workspace?.view === 'cases' && actor.role === 'doctor'
        ? Array.from(
            await tx.execute<{
              id: string;
              name: string | null;
              arrivedAt: string;
              visitKind: VisitKind;
            }>(sql`
          select id,name,arrived_at::text "arrivedAt",visit_kind "visitKind"
          from public.clinic_doctor_arrivals(${ctx.ownerFilter ?? null}::uuid)`),
          )
        : [],
    archivedEncounter: archive?.encounter ?? null,
    archiveFilingOffer: archive?.filingOffer ?? null,
    importedHistory: workspace?.archivedEntry
      ? (archive?.history ?? null)
      : selected?.domain === 'clinical' && workspace
        ? await readImportedHistory(tx, selected.id, ctx.ownerFilter)
        : null,
    events:
      view === 'controls' && workspace?.day
        ? await readClinicCalendar(tx, ctx, { day: workspace.day })
        : selected?.domain === 'clinical' && workspace
          ? await readClinicCalendar(tx, ctx, { contactId: selected.contactId })
          : [],
    list: [
      ...list,
      ...paperChoices.map((paper) => ({
        id: paper.id,
        name: paper.name,
        revision: paper.revision,
        domain: 'historical' as const,
      })),
    ],
    selected,
    prices: available.prices,
    purchases,
    options: available.options,
    summary:
      selected?.domain === 'commercial' && canReadCash(actor) ? balances(selected.body) : null,
  };
}

export function mayPrintClinicWorkflow(work: Awaited<ReturnType<typeof loadClinicWorkflows>>) {
  const { actor, selected } = work;
  return Boolean(
    actor.printDocuments &&
    selected &&
    (selected.domain === 'clinical'
      ? selected.body.consultation?.finalized
      : selected.domain === 'historical'
        ? selected.body.record?.submit
        : canReadCash(actor) && selected.body.offers.length),
  );
}

export const printSelection = z.object({
  variant: z.enum(['case', 'control', 'payment', 'movement']),
  entry: z.number().int().min(0).max(9999),
});

export function hasPrintSelection(
  work: Awaited<ReturnType<typeof loadClinicWorkflows>>,
  choice: z.infer<typeof printSelection>,
) {
  if (!mayPrintClinicWorkflow(work)) return false;
  if (choice.variant === 'case') return choice.entry === 0;
  const selected = work.selected;
  if (choice.variant === 'control') {
    const control =
      selected?.domain === 'clinical' ? selected.body.controls[choice.entry] : undefined;
    return control?.status === 'completed' && Boolean(control.attendedAt);
  }
  return (
    selected?.domain === 'commercial' &&
    Boolean(
      (choice.variant === 'payment' ? selected.body.payments : selected.body.movements)[
        choice.entry
      ],
    )
  );
}

export async function recordClinicPrint(
  ctx: WorkflowScope,
  id: string,
  revision: number,
  requestId: string,
  choice: z.infer<typeof printSelection>,
) {
  return withOrgCore(ctx, async (tx) => {
    const work = await readClinicWork(tx, ctx, id);
    if (!hasPrintSelection(work, choice)) throw error(404, 'Not found');
    if (work.selected?.revision !== revision) return reject('stale-revision');
    const variant = choice.variant === 'control' ? 'case' : choice.variant;
    const control =
      choice.variant === 'control' && work.selected.domain === 'clinical'
        ? (work.selected.body.controls[choice.entry]?.id ?? null)
        : null;
    await tx.execute(sql`insert into public.clinic_print_requests(org_id,case_id,request_id,actor,revision,variant,entry_number,clinical_control_key)
      values(${ctx.tenantId}::uuid,${id}::uuid,${requestId}::uuid,${work.actor.profile}::uuid,${revision},${variant},${choice.entry},${control})
      on conflict do nothing`);
    const [match] = await tx.execute<{ matches: boolean }>(sql`select
      case_id=${id}::uuid and revision=${revision} and variant=${variant} and entry_number=${choice.entry}
        and clinical_control_key is not distinct from ${control}::text matches
      from public.clinic_print_requests where org_id=${ctx.tenantId}::uuid and actor=${work.actor.profile}::uuid and request_id=${requestId}::uuid`);
    if (!match?.matches) return reject('request-conflict');
    return { printable: true };
  });
}

export function findWorkflowContacts(ctx: WorkflowScope, query: string) {
  return withOrgCore(ctx, async (tx) => {
    const actor = await actorFor(tx, ctx);
    if (!(
      actor.role === 'doctor' ||
      actor.role === 'digitizer' ||
      (actor.role === 'cosmetologist' && actor.initialCosmetology)
    )) {
      throw error(404, 'Not found');
    }
    return Array.from(
      await tx.execute<{
        id: string;
        name: string | null;
      }>(sql`select id,display_name name from public.crm_contacts
      where org_id=${ctx.tenantId} and deleted_at is null and strpos(lower(display_name),lower(${query}))>0
        and (${ctx.ownerFilter ?? null}::uuid is null or owner_id=${ctx.ownerFilter ?? null}::uuid)
      order by display_name,id limit 15`),
    );
  });
}

export function openConsultationArrival(ctx: WorkflowScope, arrivalId: string) {
  return withOrgCore(ctx, async (tx) => {
    const [result] = await tx.execute<{ id: string | null }>(sql`
      select public.clinic_open_consultation_arrival(${arrivalId}::uuid,${ctx.ownerFilter ?? null}::uuid) id`);
    if (!result?.id) throw error(404, 'Not found');
    return result.id;
  });
}

export function createWorkflow(
  ctx: WorkflowScope,
  id: string,
  domain: WorkflowDomain,
  contactId: string,
  origin?: string,
) {
  return withOrgCore(ctx, async (tx) => {
    const actor = await actorFor(tx, ctx);
    const canCreate =
      domain === 'clinical'
        ? actor.role === 'doctor' || (actor.role === 'cosmetologist' && actor.initialCosmetology)
        : domain === 'historical'
          ? actor.role === 'digitizer'
          : actor.role === 'doctor';
    if (!canCreate) return reject('role');
    const [contact] =
      await tx.execute(sql`select id from public.crm_contacts where id=${contactId}::uuid
      and org_id=${ctx.tenantId} and deleted_at is null
      and (${ctx.ownerFilter ?? null}::uuid is null or owner_id=${ctx.ownerFilter ?? null}::uuid)`);
    if (!contact) return reject('contact');
    if (domain === 'commercial') {
      if (!origin) return reject('commercial-origin');
      const linked = await readCase(tx, ctx, origin);
      if (
        linked.domain !== 'clinical' ||
        linked.contactId !== contactId ||
        !linked.body.consultation?.finalized ||
        linked.body.consultation.profile !== actor.profile
      )
        return reject('commercial-origin');
    } else if (origin) return reject('commercial-origin');
    const body =
      domain === 'clinical'
        ? newClinical()
        : domain === 'commercial'
          ? { ...newCommercial(), priceEvents: [] }
          : newHistory();
    await tx.execute(sql`insert into public.clinic_workflow_cases(org_id,id,domain,contact_id,creator,clinical_origin,body,revision)
      values (${ctx.tenantId}::uuid,${id}::uuid,${domain},${contactId}::uuid,${actor.profile}::uuid,${origin ?? null}::uuid,
        ${JSON.stringify(body)}::text::jsonb,0) on conflict do nothing`);
    const saved = await readCase(tx, ctx, id);
    if (
      saved.domain !== domain ||
      saved.contactId !== contactId ||
      saved.creator !== actor.profile ||
      saved.origin !== (origin ?? null)
    )
      return reject('request-conflict');
    return saved.id;
  });
}

async function applyCommand(
  tx: CoreTx,
  ctx: WorkflowScope,
  selected: CaseRow & Contents,
  input: unknown,
  now: string,
  actor: z.infer<typeof actorSchema>,
) {
  if (selected.domain === 'historical')
    return evolveHistory(
      selected.body,
      historyCommand.parse(input),
      actor.role,
      selected.creator === actor.profile,
    );
  if (selected.domain === 'commercial') {
    const command = commercialCommand.parse(input);
    const available = await catalog(tx, ctx, actor.role);
    let evaluatedProducts: string[] = [];
    if (command.type === 'evaluate' || (command.type === 'offer' && command.kind === 'medical')) {
      const visit = selected.origin && (await readCase(tx, ctx, selected.origin));
      if (
        !visit ||
        visit.domain !== 'clinical' ||
        visit.contactId !== selected.contactId ||
        !visit.body.consultation?.finalized ||
        visit.body.consultation.profile !== actor.profile
      )
        return reject('evaluating-doctor');
      evaluatedProducts = available.prices.map((price) => price.product);
    }
    return evolveCommercial(selected.body, command, actor.role, now, {
      ...available,
      catalogue: available.prices.map((price) => price.product),
      prices: available.prices.flatMap((price) => (price.unit === null ? [] : [price])),
      evaluatedProducts,
      handleCash: actor.handleCash,
    });
  }
  const command = clinicalCommand.parse(input);
  if (command.type !== 'procedure') return evolveClinical(selected.body, command, actor, now);
  if (!command.saleId) return reject('procedure-sale');
  const occurredAt = command.at === 'now' ? now : command.at;
  const [item] = await tx.execute<{
    product: string;
    quantity: number;
    fully_paid: boolean;
    needs_evaluation: boolean;
    approved: boolean;
  }>(sql`
    select * from public.clinic_workflow_purchase_proof(${selected.id}::uuid,${command.saleId}::uuid,${command.reference},${occurredAt}::timestamptz)`);
  if (!item) return reject('procedure-sale');
  const reference = `${command.saleId}/${command.reference}`;
  const already = [
    ...selected.body.initialProcedures,
    ...selected.body.controls.flatMap((control) => control.procedures),
  ].filter((procedure) => procedure.reference === reference);
  if (!item.fully_paid) return reject('procedure-eligibility');
  if (already.length >= item.quantity) return reject('procedure-quantity');
  const proof = {
    product: item.product,
    fullyPaid: item.fully_paid,
    used: already.length,
    evaluationRequired: item.needs_evaluation,
    evaluationApproved: item.approved,
    doctorFirst: already.some(
      (procedure) =>
        procedure.role === 'doctor' && Date.parse(procedure.at) < Date.parse(occurredAt),
    ),
  };
  return evolveClinical(
    selected.body,
    { ...command, at: occurredAt, reference },
    actor,
    now,
    proof,
  );
}

/** Recover the caller's own acknowledged commercial operation without rerunning it. */
export function lookupCommercialWorkflowRequest(
  ctx: WorkflowScope,
  caseId: string,
  requestId: string,
  discard = false,
) {
  return withOrgCore(ctx, async (tx) => {
    const actor = await actorFor(tx, ctx);
    const selected = await readCase(tx, ctx, caseId, discard);
    if (selected.domain !== 'commercial') throw error(404, 'Not found');
    const scope = sql`org_id=${ctx.tenantId}::uuid and case_id=${caseId}::uuid
      and request_id=${requestId}::uuid and actor=${actor.profile}::uuid`;
    const [result] = await tx.execute<{ committed: boolean; discarded: boolean }>(sql`
      select exists(select from public.clinic_workflow_revisions where ${scope}) committed,
        exists(select from public.clinic_commercial_discards where ${scope}) discarded
    `);
    if (result?.committed) return { committed: true };
    if (result?.discarded) return { committed: false, discarded: true };
    if (!discard) return { committed: false };
    await tx.execute(sql`insert into public.clinic_commercial_discards(org_id,case_id,request_id,actor)
      values(${ctx.tenantId}::uuid,${caseId}::uuid,${requestId}::uuid,${actor.profile}::uuid)`);
    return { committed: false, discarded: true };
  });
}

export function runWorkflow(
  ctx: WorkflowScope,
  request: { caseId: string; requestId: string; revision: number; command: unknown },
) {
  return withOrgCore(ctx, async (tx) => {
    const actor = await actorFor(tx, ctx);
    const paper = historyCommand.safeParse(request.command);
    if (paper.success && paper.data.type === 'reconcile') {
      if (!actor.reconcilePaper) return reject('historical-reconciliation');
      const [row] = await tx.execute<{ outcome: string }>(sql`
        select public.clinic_reconcile_paper(${request.caseId}::uuid,${ctx.ownerFilter ?? null}::uuid,
          ${request.revision},${request.requestId}::uuid,${paper.data.reason}) outcome
      `);
      if (!row || row.outcome === 'denied') throw error(404, 'Not found');
      if (!['saved', 'replayed'].includes(row.outcome)) return reject(row.outcome);
      return { replayed: row.outcome === 'replayed' };
    }
    const selected = await readCase(tx, ctx, request.caseId, true);
    // The key belongs to a case and its authenticated actor. Reusing the key
    // with different content gives a conflict instead of re-running a command.
    const parsed =
      selected.domain === 'clinical'
        ? clinicalCommand.parse(request.command)
        : selected.domain === 'commercial'
          ? commercialCommand.parse(request.command)
          : historyCommand.parse(request.command);
    const fingerprint = createHash('sha256').update(JSON.stringify(parsed)).digest('hex');
    const [previous] = await tx.execute<{
      actor: string;
      fingerprint: string;
    }>(sql`select actor,fingerprint
      from public.clinic_workflow_revisions where org_id=${ctx.tenantId}::uuid and case_id=${request.caseId}::uuid and request_id=${request.requestId}::uuid`);
    if (previous) {
      if (previous.actor !== actor.profile || previous.fingerprint !== fingerprint)
        return reject('request-conflict');
      return { replayed: true };
    }
    if (selected.domain === 'commercial') {
      const [discarded] = await tx.execute(sql`select 1 from public.clinic_commercial_discards
        where org_id=${ctx.tenantId}::uuid and case_id=${request.caseId}::uuid
          and request_id=${request.requestId}::uuid and actor=${actor.profile}::uuid`);
      if (discarded) return reject('request-discarded');
    }
    if (selected.revision !== request.revision) return reject('stale-revision');
    if (parsed.type === 'complete' && parsed.arrivalId) {
      const [choice] = await tx.execute(sql`
        select 1 from jsonb_array_elements(public.clinic_control_arrival_choices(
          ${parsed.arrivalId}::uuid,${ctx.ownerFilter ?? null}::uuid)) choice
        where choice->>'caseId'=${selected.id} and choice->>'controlId'=${parsed.id}
      `);
      if (!choice) return reject('control-arrival');
    }

    const [time] = await tx.execute<{ now: string }>(sql`select now()::text now`);
    if (!time) return reject('server-time');
    const state = await applyCommand(
      tx,
      ctx,
      selected,
      parsed,
      new Date(time.now).toISOString(),
      actor,
    );
    let changes: unknown = state;
    if (selected.domain === 'commercial') {
      const {
        payments,
        movements,
        closedLines,
        pricingLocked: _pricingLocked,
        ...deal
      } = commercialState.parse(state);
      changes = {
        ...(actor.role === 'doctor' ? { offers: deal.offers } : deal),
        ...(canReadCash(actor) ? { payments, movements, closedLines } : {}),
      };
    }
    const body = JSON.stringify(changes);
    const [saved] = await tx.execute<{
      revision: number;
    }>(sql`update public.clinic_workflow_cases set revision=revision+1,
      body=${body}::text::jsonb,updated_at=now() where org_id=${ctx.tenantId}::uuid and id=${request.caseId}::uuid
      and revision=${selected.revision} returning revision`);
    if (!saved) return reject('stale-revision');
    await tx.execute(sql`insert into public.clinic_workflow_revisions(org_id,case_id,revision,request_id,actor,event,fingerprint,body,control_arrival_id)
      values(${ctx.tenantId}::uuid,${request.caseId}::uuid,${saved.revision},${request.requestId}::uuid,${actor.profile}::uuid,
        ${parsed.type},${fingerprint},${body}::text::jsonb,${parsed.type === 'complete' ? (parsed.arrivalId ?? null) : null}::uuid)`);
    if (parsed.type === 'consultation' && parsed.finish) {
      const [settled] = await tx.execute<{ outcome: string }>(sql`
        select public.clinic_settle_consultation_arrival(${selected.id}::uuid,
          ${saved.revision},${ctx.ownerFilter ?? null}::uuid) outcome
      `);
      if (settled?.outcome !== 'attended' && settled?.outcome !== 'standalone')
        return reject('consultation-arrival');
    }
    if (parsed.type === 'complete' && parsed.arrivalId) {
      const [closed] = await tx.execute<{ attended: boolean }>(sql`
        select public.clinic_finish_control_arrival(${parsed.arrivalId}::uuid,${selected.id}::uuid,
          ${parsed.id},${saved.revision},${ctx.ownerFilter ?? null}::uuid) attended`);
      if (!closed?.attended) return reject('control-arrival');
    }
    return { replayed: false };
  });
}
