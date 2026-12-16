import type { PageServerLoad } from './$types';
import { datasetCtx, isDenied } from '$server/auth/dataset-ctx';
import {
  listBundleEdges,
  listPaymentsFor,
  listSellables,
  listTickets,
  listShifts,
} from '$server/services/pos.service';
import { foldPayments } from '../history/payments-fold';
import { aggregateBundles } from '../catalog/bundle-aggregates';
import { listResources, listEventTypes } from '$server/services/scheduling.service';
import { getUserNames } from '$server/services/user.service';
import { schedulingTimeZone, todayIn } from '$lib/components/scheduling/calendar-window';
import { zonedDayWindow } from '$lib/components/dashboard/date-range/url';

/** View perm (`pos.sell:view`) is enforced centrally by the root layout guard
 *  (MODULE_SUBRESOURCES) — this load only fetches the tab's data.
 *
 *  Event types + resources feed the `?step=schedule` third step (the same two
 *  reads `/pos/appointments/new` does). Skipped entirely when the scheduling
 *  module is off: that step then never renders, so fetching for it is waste. */
// Server-rendered (hub load-speed F5 pilot): the first HTML carries the page, not an empty shell.
export const ssr = true;

export const load: PageServerLoad = async ({ locals, depends }) => {
  depends('pos:sell');
  const ctx = await datasetCtx(locals, 'pos');
  if (isDenied(ctx)) return { pos: ctx }; // rendered by DataSource in +page.svelte (spec 039)
  // Resources/event types are SCHEDULING data: a role may sell without viewing them, so that
  // step gets its own marker instead of the till failing.
  const schedCtx = await datasetCtx(locals, 'scheduling');

  const schedulingEnabled = locals.moduleStates?.scheduling ?? true;
  const [rawSellables, bundleEdges, resources, eventTypes] = await Promise.all([
    listSellables(ctx),
    listBundleEdges(ctx),
    schedulingEnabled && !isDenied(schedCtx) ? listResources(schedCtx) : Promise.resolve([]),
    schedulingEnabled && !isDenied(schedCtx) ? listEventTypes(schedCtx) : Promise.resolve([]),
  ]);
  // A package's stock is derived from its children (⌊child stock / qty⌋, the
  // catalog's `aggregateBundles`); the raw row carries null, which the till
  // showed as "—" while the catalog said 4 (owner 2026-10-15). Same fold,
  // same number, on both surfaces.
  const sellables = aggregateBundles(
    rawSellables.map((s) => ({
      ...s,
      cost: null,
      margin: null,
      marginPct: null,
      costable: false,
      partial: false,
    })),
    bundleEdges,
  ).map(({ cost: _c, margin: _m, marginPct: _p, costable: _a, partial: _b, ...s }) => s);

  // Today's activity popover (unified recent-sales + shift-history) is scoped
  // to the ORG's calendar day, not the browser's — a shift opened at 11pm org
  // time must not spill into "today" for a server in a different zone.
  const orgTz = schedulingTimeZone(resources);
  const today = todayIn(orgTz);
  const todayStart = zonedDayWindow(today, today, orgTz).from ?? undefined;
  // The activity only fills the Activity popover: streamed, so its two sequential query waves
  // never hold the server-rendered till (hub load-speed F5).
  const activity = (async () => {
    const [todayTickets, shifts] = await Promise.all([
      listTickets(ctx, { from: todayStart, limit: 200 }),
      listShifts(ctx, { from: todayStart, limit: 50 }),
    ]);
    // Shifts are per user now, so the activity list names whose register each
    // row was — one batched profile lookup for the whole list. The payment
    // methods ride along so a cashier spots a mis-tendered sale in the popover
    // (spec 2026-10-15 T1) — same fold the history page reads.
    const [openerNames, payments] = await Promise.all([
      getUserNames(shifts.map((s) => s.openedBy)).catch(() => new Map<string, string>()),
      listPaymentsFor(ctx, { ticketIds: todayTickets.map((t) => t.id) }),
    ]);
    const { byTicket } = foldPayments(payments);
    return {
      todayTickets: todayTickets.map((t) => ({ ...t, payments: byTicket.get(t.id) ?? [] })),
      todayShifts: shifts.map((s) => ({
        ...s,
        openedByName: (s.openedBy && openerNames.get(s.openedBy)) || null,
      })),
    };
  })();

  return {
    pos: {
      sellables,
      activity,
      schedulingEnabled,
      orgTz,
      stockEnabled: locals.moduleStates?.stock ?? true,
      resources: isDenied(schedCtx)
        ? schedCtx
        : resources.filter((r) => r.active).map((r) => ({ id: r.id, name: r.name })),
      eventTypes: isDenied(schedCtx)
        ? schedCtx
        : eventTypes.map((e) => ({
            id: e.id,
            title: e.title,
            productId: e.productId ?? null,
            active: e.active,
          })),
    },
  };
};
