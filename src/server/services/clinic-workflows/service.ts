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

export const workflowDomain = z.enum(['clinical', 'historical', 'commercial']);
export type WorkflowDomain = z.infer<typeof workflowDomain>;
export type WorkflowScope = CoreCtx & { ownerFilter?: string };
const actorSchema = z.object({
  role: clinicRole,
  profile: z.uuid(),
  initialCosmetology: z.boolean(),
  printDocuments: z.boolean(),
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
    await tx.execute(sql`select role,profile_id::text profile,initial_cosmetology "initialCosmetology", print_documents "printDocuments",
    to_jsonb(cosmetology_products) "cosmetologyProducts" from public.clinic_workflow_staff
    where org_id=${ctx.tenantId}::uuid and profile_id=${ctx.profileId}::uuid`);
  if (!raw) throw error(404, 'Not found');
  return actorSchema.parse(raw);
}

async function readCase(tx: CoreTx, ctx: WorkflowScope, id: string, lock = false) {
  const [row] =
    await tx.execute<CaseRow>(sql`select w.id,w.contact_id "contactId",c.display_name name,
    w.clinical_origin origin,w.creator,w.revision,w.domain,w.body
    from public.clinic_workflow_cases w join public.crm_contacts c on c.id=w.contact_id and c.org_id=w.org_id::text
    where w.org_id=${ctx.tenantId}::uuid and w.id=${id}::uuid and c.deleted_at is null
      and (${ctx.ownerFilter ?? null}::uuid is null or c.owner_id=${ctx.ownerFilter ?? null}::uuid)
    ${lock ? sql`for update of w` : sql``}`);
  if (!row) throw error(404, 'Not found');
  return { ...row, ...contents.parse(row) };
}

const priceSchema = z.object({
  product: z.uuid(),
  label: z.string(),
  unit: z.number().int(),
  requiresEvaluation: z.boolean(),
  performable: z.boolean(),
});
async function catalog(tx: CoreTx, ctx: WorkflowScope) {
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
  }>(sql`select kind,key,label from public.clinic_workflow_options
    where org_id=${ctx.tenantId}::uuid order by label,key`);
  return {
    prices: priceSchema.array().parse(Array.from(listed)),
    options: Array.from(options),
    discountKeys: options.filter((o) => o.kind === 'discount').map((o) => o.key),
    methods: options.filter((o) => o.kind === 'payment').map((o) => o.key),
  };
}

// TODO(handoff): Publish verified clinic role and case grants from the approved roster.
// Keep operational writes isolated until the case and financial handoffs in
// minion-meta/proposals/2026-12-21-clinic-cutover-parity.md are resolved.
export function loadClinicWorkflows(ctx: WorkflowScope, id: string | null) {
  return withOrgCore(ctx, async (tx) => {
    const actor = await actorFor(tx, ctx);
    const list = await tx.execute<{
      id: string;
      domain: WorkflowDomain;
      name: string | null;
      revision: number;
    }>(sql`
      select w.id,w.domain,c.display_name name,w.revision from public.clinic_workflow_cases w join public.crm_contacts c
        on c.id=w.contact_id and c.org_id=w.org_id::text where w.org_id=${ctx.tenantId}::uuid and c.deleted_at is null
        and (${ctx.ownerFilter ?? null}::uuid is null or c.owner_id=${ctx.ownerFilter ?? null}::uuid)
      order by w.updated_at desc,w.id limit 100`);
    const selected = id ? await readCase(tx, ctx, id) : null;
    // Cash staff can reconcile the paper totals via an explicit case assignment.
    // The HTTP response only needs the document reference, date and totals.
    if (selected?.domain === 'historical' && !['doctor', 'digitizer'].includes(actor.role)) {
      if (selected.body.record) {
        selected.body.record.summary = '';
        selected.body.record.measures = undefined;
      }
      selected.body.corrections = [];
    }
    const available =
      selected?.domain === 'commercial' ? await catalog(tx, ctx) : { prices: [], options: [] };
    const purchases =
      selected?.domain === 'clinical' && selected.body.consultation?.finalized
        ? Array.from(
            await tx.execute<{ sale_id: string; line_id: string; label: string }>(sql`
          select sale_id,line_id,label from public.clinic_workflow_purchase_choices(${selected.id}::uuid)
        `),
          )
        : [];
    return {
      actor,
      list: Array.from(list),
      selected,
      prices: available.prices,
      purchases,
      options: available.options,
      summary: selected?.domain === 'commercial' ? balances(selected.body) : null,
    };
  });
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
        : selected.body.offers.length),
  );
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
        !linked.body.consultation?.finalized
      )
        return reject('commercial-origin');
    } else if (origin) return reject('commercial-origin');
    const body =
      domain === 'clinical'
        ? newClinical()
        : domain === 'commercial'
          ? newCommercial()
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
    const available = await catalog(tx, ctx);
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
      evaluatedProducts,
    });
  }
  const command = clinicalCommand.parse(input);
  if (command.type !== 'procedure') return evolveClinical(selected.body, command, actor, now);
  if (!command.saleId) return reject('procedure-sale');
  const [item] = await tx.execute<{
    product: string;
    quantity: number;
    fully_paid: boolean;
    needs_evaluation: boolean;
    approved: boolean;
  }>(sql`
    select * from public.clinic_workflow_purchase_proof(${selected.id}::uuid,${command.saleId}::uuid,${command.reference},${command.at}::timestamptz)`);
  if (!item) return reject('procedure-sale');
  const reference = `${command.saleId}/${command.reference}`;
  const already = [
    ...selected.body.initialProcedures,
    ...selected.body.controls.flatMap((control) => control.procedures),
  ].filter((procedure) => procedure.reference === reference);
  if (already.length >= item.quantity) return reject('procedure-quantity');
  const proof = {
    product: item.product,
    fullyPaid: item.fully_paid,
    used: already.length,
    evaluationRequired: item.needs_evaluation,
    evaluationApproved: item.approved,
    doctorFirst: already.some((procedure) => procedure.role === 'doctor'),
  };
  return evolveClinical(selected.body, { ...command, reference }, actor, now, proof);
}

export function runWorkflow(
  ctx: WorkflowScope,
  request: { caseId: string; requestId: string; revision: number; command: unknown },
) {
  return withOrgCore(ctx, async (tx) => {
    const actor = await actorFor(tx, ctx);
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
    if (selected.revision !== request.revision) return reject('stale-revision');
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
    const body = JSON.stringify(state);
    const [saved] = await tx.execute<{
      revision: number;
    }>(sql`update public.clinic_workflow_cases set revision=revision+1,
      body=${body}::text::jsonb,updated_at=now() where org_id=${ctx.tenantId}::uuid and id=${request.caseId}::uuid
      and revision=${selected.revision} returning revision`);
    if (!saved) return reject('stale-revision');
    await tx.execute(sql`insert into public.clinic_workflow_revisions(org_id,case_id,revision,request_id,actor,event,fingerprint,body)
      values(${ctx.tenantId}::uuid,${request.caseId}::uuid,${saved.revision},${request.requestId}::uuid,${actor.profile}::uuid,
        ${parsed.type},${fingerprint},${body}::text::jsonb)`);
    return { replayed: false };
  });
}
