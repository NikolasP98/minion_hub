import { randomUUID } from 'node:crypto';
import { error, fail } from '@sveltejs/kit';
import { z } from 'zod';
import { requireDataset } from '$server/auth/dataset-ctx';
import { fromSameOrigin } from '$server/auth/csrf';
import { ownerFilter } from '$server/services/rbac.service';
import { closeArrival, loadReception, registerArrival } from '$server/services/clinic-reception';
import type { Actions, PageServerLoad, RequestEvent } from './$types';

const registration = z.object({ id: z.uuid(), contactId: z.uuid() });
const closure = z.object({ id: z.uuid(), status: z.enum(['attended', 'withdrawn']) });

async function context(locals: App.Locals) {
  const ctx = await requireDataset(locals, 'crm');
  return { ...ctx, ownerOnly: Boolean(await ownerFilter(locals, 'crm')) };
}

async function formInput(event: RequestEvent) {
  if (!fromSameOrigin(event.request, event.url)) throw error(403, 'Same origin required');
  event.setHeaders({ 'cache-control': 'private, no-store' });
  const ctx = await context(event.locals);
  return { ctx, fields: Object.fromEntries(await event.request.formData()) };
}

export const load: PageServerLoad = async ({ locals, request, setHeaders }) => {
  if (request.method === 'GET') setHeaders({ 'cache-control': 'private, no-store' });
  const { arrivals } = await loadReception(await context(locals), '');
  return { arrivals };
};

export const actions = {
  // TODO(handoff): Integrate the approved intake feed and patient-creation
  // authority. This search returns existing contacts only (Hub #1626).
  search: async (event) => {
    const { ctx, fields } = await formInput(event);
    const parsed = z.string().trim().min(2).max(100).safeParse(fields.query);
    if (!parsed.success) return fail(400, { invalid: true });
    const { contacts } = await loadReception(ctx, parsed.data);
    return { matches: contacts.map((contact) => ({ ...contact, requestId: randomUUID() })) };
  },
  arrive: async (event) => {
    const { ctx, fields } = await formInput(event);
    const parsed = registration.safeParse(fields);
    if (!parsed.success) return fail(400, { invalid: true });
    if (!(await registerArrival(ctx, parsed.data.id, parsed.data.contactId)))
      return fail(409, { invalid: true });
    return { saved: true };
  },
  close: async (event) => {
    const { ctx, fields } = await formInput(event);
    const parsed = closure.safeParse(fields);
    if (!parsed.success) return fail(400, { invalid: true });
    if (!(await closeArrival(ctx, parsed.data.id, parsed.data.status)))
      return fail(409, { invalid: true });
    return { saved: true };
  },
} satisfies Actions;
