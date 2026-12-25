import type { RequestHandler } from '@sveltejs/kit';
import { json, error } from '@sveltejs/kit';
import { getCoreCtx } from '$server/auth/core-ctx';
import { isModuleEnabled } from '$server/services/modules.service';
import { getPosSettings, getTicket } from '$server/services/pos.service';
import { isStoredValue } from '$server/services/pos/never-arrived';
import { unchargedAppointments } from '$server/services/pos/sale-appointments';

/**
 * GET /api/pos/tickets/:id. With `?appointments`, also the client's
 * appointments no live sale charges yet, so the schedule step can offer
 * "Usar la cita del …" before "Agendar nueva" (spec 133).
 */
export const GET: RequestHandler = async ({ locals, params, url }) => {
  const ctx = await getCoreCtx(locals);
  if (!ctx) throw error(401);
  if (!(await isModuleEnabled(ctx, 'pos'))) throw error(404);
  const [ticket, settings] = await Promise.all([getTicket(ctx, params.id!), getPosSettings(ctx)]);
  if (!ticket) throw error(404);
  // The void dialog names each payment by its method and must know client credit.
  const methods = settings.methods.map(({ id, label }) => ({
    id,
    label,
    storedValue: isStoredValue(id, settings.methods),
  }));
  const result = { ...ticket, methods };
  if (!url.searchParams.has('appointments')) return json(result);
  const { partyId, crmContactId } = result.ticket;
  return json({
    ...result,
    appointments: await unchargedAppointments(ctx, { partyId, crmContactId }),
  });
};
