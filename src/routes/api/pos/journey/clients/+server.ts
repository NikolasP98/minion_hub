import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from '@sveltejs/kit';
import { datasetCtx, isDenied } from '$server/auth/dataset-ctx';
import { isModuleEnabled } from '$server/services/modules.service';
import { ownerFilter, requireOrgCapability } from '$server/services/rbac.service';
import { listResources } from '$server/services/scheduling.service';
import { listUnbookedClients } from '$server/services/appointment-journey.service';
import { appointmentJourneyEnabled } from '$server/services/appointment-journey-config';
import { bookingDayCutoff } from '$lib/components/scheduling/booking-lifecycle';
import { schedulingTimeZone } from '$lib/components/scheduling/calendar-window';

/** GET /api/pos/journey/clients?offset=N — the next page of clients with nothing booked. */
export const GET: RequestHandler = async ({ locals, url }) => {
  await requireOrgCapability(locals, 'pos', 'view');
  const sched = await datasetCtx(locals, 'scheduling');
  const crm = await datasetCtx(locals, 'crm');
  if (isDenied(sched) || isDenied(crm)) throw error(403);
  if (!appointmentJourneyEnabled(sched.tenantId)) throw error(404);
  if (!(await isModuleEnabled(sched, 'pos')) || !(await isModuleEnabled(sched, 'scheduling')))
    throw error(404);
  const offset = Number(url.searchParams.get('offset') ?? 0);
  if (!Number.isInteger(offset) || offset < 0) throw error(400, 'offset must be a whole number');
  const orgTz = schedulingTimeZone(await listResources(sched));
  return json(
    await listUnbookedClients(crm, {
      from: bookingDayCutoff(new Date(), orgTz) ?? new Date(),
      offset,
      ownerId: await ownerFilter(locals, 'crm'),
    }),
  );
};
