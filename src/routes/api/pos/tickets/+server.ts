import type { RequestHandler } from '@sveltejs/kit';
import { json, error } from '@sveltejs/kit';
import { z } from 'zod';
import { getCoreCtx } from '$server/auth/core-ctx';
import { parseBody } from '$server/api/validate';
import { isModuleEnabled } from '$server/services/modules.service';
import { requireOrgCapability } from '$server/services/rbac.service';
import { listTickets, submitTicket } from '$server/services/pos.service';
import { handlePosError } from '../_errors';
import { parseInclusiveEnd } from '$lib/components/dashboard/date-range/url';

const lineSchema = z.object({
  kind: z.enum(['service', 'product']),
  finProductId: z.string().min(1).nullable().optional(),
  bookingId: z.string().min(1).nullable().optional(),
  bookingServiceChange: z.strictObject({ fromProductId: z.uuid() }).optional(),
  description: z.string().min(1).max(500),
  qty: z.number().finite(),
  unitPrice: z.number().finite(),
  discount: z.number().finite().optional(),
  planId: z.string().uuid().nullable().optional(),
  planRemaining: z.number().finite().nonnegative().optional(),
  redemptionId: z.string().uuid().nullable().optional(),
});

const paymentSchema = z.object({
  method: z.string().min(1).max(40),
  amount: z.number().finite().nonnegative(),
  tendered: z.number().finite().nullable().optional(),
});

// `payments` may be EMPTY: a ticket made up only of package-redeemed lines
// totals 0, and its money moved when the package was sold (spec §3.2). The
// service's `sum(payments) === total` invariant covers that case exactly —
// a 0-total ticket with a non-empty payment set still fails `payment_mismatch`.
const postSchema = z.object({
  lines: z.array(lineSchema).min(1),
  payments: z.array(paymentSchema),
  partyId: z.string().max(200).nullable().optional(),
  crmContactId: z.string().max(200).nullable().optional(),
  customerName: z.string().max(500).nullable().optional(),
  discount: z.number().finite().optional(),
  note: z.string().max(20_000).nullable().optional(),
  allowNegativeStock: z.boolean().optional(),
  paymentPolicyRevision: z.string().regex(/^[0-9a-f]{64}$/),
  /** Client-chosen id: a repeat of a committed charge returns that ticket (200). */
  ticketId: z.string().uuid().optional(),
});

/** GET /api/pos/tickets?shiftId=&from=&to=&limit= */
export const GET: RequestHandler = async ({ locals, url }) => {
  const ctx = await getCoreCtx(locals);
  if (!ctx) throw error(401);
  if (!(await isModuleEnabled(ctx, 'pos'))) throw error(404);
  const limitParam = url.searchParams.get('limit');
  const limit = limitParam ? Number(limitParam) : undefined;
  const fromParam = url.searchParams.get('from');
  const fromDate = fromParam ? new Date(fromParam) : undefined;
  // `to` is INCLUSIVE of the whole day — listTickets compares with `<=`, so a
  // date-only bound must be widened past midnight or that day vanishes.
  const toDate = parseInclusiveEnd(url.searchParams.get('to'));
  return json(
    await listTickets(ctx, {
      shiftId: url.searchParams.get('shiftId') ?? undefined,
      from: fromDate && !Number.isNaN(fromDate.getTime()) ? fromDate : undefined,
      to: toDate,
      limit: limit && Number.isFinite(limit) ? Math.min(limit, 500) : undefined,
    }),
  );
};

/** POST /api/pos/tickets */
export const POST: RequestHandler = async ({ locals, request }) => {
  const ctx = await getCoreCtx(locals);
  if (!ctx) throw error(401);
  if (!(await isModuleEnabled(ctx, 'pos'))) throw error(404);
  await requireOrgCapability(locals, 'pos', 'create');
  const body = await parseBody(request, postSchema);
  // Selling below available stock is an owner/manager call, not a cashier one
  // — gate the override itself, separately from the base 'create' capability
  // every till operator already has.
  if (body.allowNegativeStock) await requireOrgCapability(locals, 'pos', 'manage');
  const actor = {
    id: ctx.profileId ?? null,
    name: locals.user?.displayName ?? locals.user?.email ?? null,
  };
  try {
    const { ticket, stockWarning, replayed } = await submitTicket(ctx, {
      lines: body.lines,
      payments: body.payments,
      partyId: body.partyId ?? null,
      crmContactId: body.crmContactId ?? null,
      customerName: body.customerName ?? null,
      discount: body.discount,
      note: body.note ?? null,
      actor,
      allowNegativeStock: body.allowNegativeStock ?? false,
      paymentPolicyRevision: body.paymentPolicyRevision,
      ticketId: body.ticketId,
    });
    return json({ ok: true, ticket, stockWarning }, { status: replayed ? 200 : 201 });
  } catch (e) {
    return handlePosError(e);
  }
};
