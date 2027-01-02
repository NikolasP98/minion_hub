import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { datasetCtx, isDenied } from '$server/auth/dataset-ctx';
import { getPosSettings, getTicket, profileNames } from '$server/services/pos.service';
import { creditPaymentIds, creditSpent } from '$server/services/pos/credit-payments';
import { usedCreditIds } from '$server/services/pos/never-arrived';
import { getSaleVoid } from '$server/services/pos/sale-void';
import { uuidParamOr404 } from '$server/utils/uuid-param';

/**
 * A submitted POS ticket, read-only — the "invoice page" the appointment drawer
 * and the payments hover card link to. The module-toggle 404 is enforced
 * centrally by the (app) route hook guard (routing-simplification spec S2), and
 * `pos:view` comes from the `/pos` prefix rule in the route-access registry, so
 * this load only resolves the record.
 */
export const load: PageServerLoad = async ({ locals, params, depends }) => {
  uuidParamOr404(params.id);
  const ctx = await datasetCtx(locals, 'pos');
  if (isDenied(ctx)) return { pos: ctx }; // rendered by DataSource in +page.svelte (spec 039)
  depends('pos:ticket');

  const [ticket, settings, spent] = await Promise.all([
    getTicket(ctx, params.id),
    getPosSettings(ctx),
    creditSpent(ctx, params.id),
  ]);
  if (!ticket) throw error(404, 'Ticket not found');
  // The tender-correction dialog's choices (spec 2026-10-15 S1): enabled
  // methods only — a method retired from settings stays readable, not pickable.
  const methods = settings.methods
    .filter((method) => method.enabled)
    .map((method) => ({
      id: method.id,
      label: method.label,
      storeCredit: method.drawsOnCredit !== false,
    }));
  const { voidedBy } = ticket.ticket;
  const [saleVoid, names] = await Promise.all([
    getSaleVoid(ctx, ticket.ticket),
    profileNames(ctx, [voidedBy]),
  ]);
  return {
    pos: {
      ...ticket,
      methods,
      // Client credit cannot be a payment that never arrived.
      usedCreditIds: usedCreditIds(ticket.payments, spent, settings.methods),
      // Their method cannot change: the server refuses it (`store_credit_change`).
      creditPaymentIds: creditPaymentIds(ticket.payments, spent),
      emissionMode: settings.emission.mode,
      saleVoid,
      voidedByName: voidedBy ? (names[voidedBy] ?? null) : null,
    },
  };
};
