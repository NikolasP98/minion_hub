import { withOrgCore } from '$server/db/with-org-core';
import {
  archivedEntry,
  prepareArchivedControl,
} from '$server/services/clinic-workflows/imported-history';
import { createHash, randomUUID } from 'node:crypto';
import { error, fail, isHttpError, redirect } from '@sveltejs/kit';
import { z } from 'zod';
import { fromSameOrigin } from '$server/auth/csrf';
import { requireDataset } from '$server/auth/dataset-ctx';
import { ownerFilter } from '$server/services/rbac.service';
import { ClinicRuleError, limaCalendarDate } from '$server/services/clinic-workflows/clinical';
import { workflowForm } from '$server/services/clinic-workflows/form';
import {
  createWorkflow,
  findWorkflowContacts,
  loadClinicWorkflows,
  lookupCommercialWorkflowRequest,
  openConsultationArrival,
  mayPrintClinicWorkflow,
  hasPrintSelection,
  printSelection,
  recordClinicPrint,
  runWorkflow,
  workflowDomain,
} from '$server/services/clinic-workflows/service';
import type { Actions, PageServerLoad, RequestEvent } from './$types';

async function context(locals: App.Locals) {
  return {
    ...(await requireDataset(locals, 'crm')),
    ownerFilter: await ownerFilter(locals, 'crm'),
  };
}
async function input(event: RequestEvent) {
  if (!fromSameOrigin(event.request, event.url)) throw error(403, 'Same origin required');
  event.setHeaders({ 'cache-control': 'private, no-store' });
  return {
    ctx: await context(event.locals).catch(sanitizedError),
    fields: await event.request.formData(),
  };
}
function sanitizedError(cause: unknown): never {
  if (isHttpError(cause, 404)) throw error(404, 'Not found');
  if (isHttpError(cause, 401)) throw error(401, 'Authentication required');
  if (isHttpError(cause, 403)) throw error(403, 'Access denied');
  // Database errors can embed protected query parameters. Keep these off the request log.
  throw error(500, 'Clinic workflow unavailable');
}
function safeFailure(cause: unknown) {
  if (cause instanceof ClinicRuleError) return fail(409, { rejected: cause.message });
  if (cause instanceof z.ZodError) return fail(400, { rejected: 'invalid' });
  return sanitizedError(cause);
}

export const load: PageServerLoad = async ({ locals, url, request, setHeaders, isDataRequest }) => {
  if (request.method === 'GET') setHeaders({ 'cache-control': 'private, no-store' });
  // Archive links open a fresh document, so narrative never enters the router's preload cache.
  if (isDataRequest && url.searchParams.has('archive')) throw error(404, 'Not found');
  const parsed = z.uuid().safeParse(url.searchParams.get('case'));
  if (url.searchParams.has('case') && !parsed.success) throw error(404, 'Not found');
  const ctx = await context(locals).catch(sanitizedError);
  const now = new Date().toISOString();
  const view = parsed.success
    ? 'cases'
    : (z.enum(['controls', 'commercial']).safeParse(url.searchParams.get('view')).data ?? 'cases');
  const day = z.iso.date().safeParse(url.searchParams.get('day')).data ?? limaCalendarDate(now);
  const print = url.searchParams.get('view') === 'print';
  const arrival = z.uuid().safeParse(url.searchParams.get('arrival'));
  const control = z.string().min(1).max(80).safeParse(url.searchParams.get('control'));
  const archive = archivedEntry.safeParse(url.searchParams.get('archive'));
  // TODO(handoff): Qualify official historical print issuance and its signed layout
  // before enabling archive printing (clinic-cutover-parity proposal).
  if (
    url.searchParams.has('archive') &&
    (!archive.success || !parsed.success || print || arrival.success)
  )
    throw error(404, 'Not found');
  if (
    (url.searchParams.has('arrival') && (!arrival.success || print || view !== 'cases')) ||
    (url.searchParams.has('control') && (!control.success || !arrival.success || !parsed.success))
  )
    throw error(404, 'Not found');

  const work = await loadClinicWorkflows(
    ctx,
    parsed.success ? parsed.data : null,
    print
      ? undefined
      : {
          view,
          day,
          archivedEntry: archive.data,
          controlArrival: arrival.success
            ? { id: arrival.data, controlId: control.data }
            : undefined,
        },
  ).catch(sanitizedError);
  if (archive.success && !work.archivedEncounter) throw error(404, 'Not found');
  const mayPrint = mayPrintClinicWorkflow(work);
  const choice = printSelection.safeParse({
    variant: url.searchParams.get('document') ?? 'case',
    entry: Number(url.searchParams.get('entry') ?? 0),
  });
  if (print && (!choice.success || !hasPrintSelection(work, choice.data)))
    throw error(404, 'Not found');
  return {
    ...work,
    requestId: randomUUID(),
    rowId: randomUUID(),
    now,
    view,
    day,
    receiptScope:
      !print && work.selected?.domain === 'commercial'
        ? createHash('sha256')
            .update(JSON.stringify([ctx.tenantId, work.actor.profile, work.selected.id]))
            .digest('hex')
        : null,
    print,
    mayPrint,
    printChoice: choice.success ? choice.data : { variant: 'case' as const, entry: 0 },
  };
};

export const actions = {
  openArrival: async (event) => {
    const { ctx, fields } = await input(event);
    let id: string;
    try {
      id = await openConsultationArrival(ctx, z.uuid().parse(fields.get('arrivalId')));
    } catch (cause) {
      return safeFailure(cause);
    }
    redirect(303, `/clinic/workflows?case=${id}`);
  },
  commercialReceipt: async (event) => {
    const { ctx, fields } = await input(event);
    try {
      return await lookupCommercialWorkflowRequest(
        ctx,
        z.uuid().parse(fields.get('caseId')),
        z.uuid().parse(fields.get('requestId')),
        fields.get('decision') === 'discard',
      );
    } catch (cause) {
      return safeFailure(cause);
    }
  },
  prepareArchiveFiling: async (event) => {
    const { ctx, fields } = await input(event);
    try {
      const archived = archivedEntry.parse(event.url.searchParams.get('archive'));
      if (
        archived.kind !== 'control' ||
        event.url.searchParams.has('view') ||
        event.url.searchParams.has('arrival') ||
        event.url.searchParams.has('control')
      )
        throw error(404, 'Not found');
      const caseId = z.uuid().parse(event.url.searchParams.get('case'));
      const approval = z.uuid().parse(fields.get('approval'));
      const requestId = z.uuid().parse(fields.get('requestId'));
      const archiveFiling = await withOrgCore(ctx, (tx) =>
        prepareArchivedControl(
          tx,
          caseId,
          archived.reference,
          approval,
          requestId,
          ctx.ownerFilter,
        ),
      );
      if (!archiveFiling) throw error(404, 'Not found');
      return { archiveFiling };
    } catch (cause) {
      return safeFailure(cause);
    }
  },
  authorizePrint: async (event) => {
    const { ctx, fields } = await input(event);
    try {
      return await recordClinicPrint(
        ctx,
        z.uuid().parse(fields.get('id')),
        z.coerce.number().int().min(0).max(2147483646).parse(fields.get('revision')),
        z.uuid().parse(fields.get('requestId')),
        printSelection.parse({
          variant: fields.get('variant'),
          entry: Number(fields.get('entry')),
        }),
      );
    } catch (cause) {
      return safeFailure(cause);
    }
  },
  search: async (event) => {
    const { ctx, fields } = await input(event);
    const query = z.string().trim().min(2).max(100).safeParse(fields.get('query'));
    if (!query.success) return fail(400, { rejected: 'invalid' });
    const contacts = await findWorkflowContacts(ctx, query.data).catch(sanitizedError);
    return { matches: contacts.map((contact) => ({ ...contact, requestId: randomUUID() })) };
  },
  create: async (event) => {
    const { ctx, fields } = await input(event);
    let id: string;
    try {
      id = await createWorkflow(
        ctx,
        z.uuid().parse(fields.get('id')),
        workflowDomain.parse(fields.get('domain')),
        z.uuid().parse(fields.get('contact')),
        fields.get('origin') ? z.uuid().parse(fields.get('origin')) : undefined,
      );
    } catch (cause) {
      return safeFailure(cause);
    }
    redirect(303, `/clinic/workflows?case=${id}`);
  },
  save: async (event) => {
    const { ctx, fields } = await input(event);
    let handoffCase: string | undefined;
    try {
      const caseId = z.uuid().parse(fields.get('caseId'));
      const command = workflowForm(fields);
      const result = await runWorkflow(ctx, {
        caseId,
        requestId: z.uuid().parse(fields.get('requestId')),
        revision: z
          .string()
          .regex(/^\d+$/)
          .transform(Number)
          .pipe(z.number().int().max(2147483646))
          .parse(fields.get('revision')),
        command,
      });
      if (command.type === 'complete' && fields.has('arrivalId')) handoffCase = caseId;
      else return { saved: true, ...result };
    } catch (cause) {
      return safeFailure(cause);
    }
    redirect(303, `/clinic/workflows?case=${handoffCase}`);
  },
} satisfies Actions;
