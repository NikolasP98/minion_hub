import type { RequestHandler } from '@sveltejs/kit';
import { json } from '@sveltejs/kit';
import { requireAssistantCapability } from '../../_shared/action-auth';
import { listSellables, getOpenShift, listTickets } from '$server/services/pos.service';

/**
 * GET /api/gateway/query/pos?agentId=personal-<uuid>[&orgId=]&mode=sellables|shift|tickets[&shiftId=][&limit=]
 *
 * `sellables` — the merged catalog (fin_products ⋈ stk_items) an agent can
 * ring up, trimmed to the fields it needs to build a ticket line.
 * `shift` — the owner's own open shift (or null) plus its running summary.
 * `tickets` — recent tickets, optionally scoped to one shift; limit capped at 50.
 */
export const GET: RequestHandler = async ({ locals, url }) => {
  const { ctx, capabilities } = await requireAssistantCapability(locals, url, 'pos', 'view');
  const mode = url.searchParams.get('mode');

  if (mode === 'sellables') {
    const sellables = await listSellables(ctx);
    return json({
      mode,
      sellables: sellables.map((s) => ({
        productId: s.productId,
        code: s.code,
        name: s.name,
        category: s.category,
        unitPrice: s.unitPrice,
        kind: s.kind,
        stockQty: s.stockQty,
        hasMapping: s.hasMapping,
      })),
    });
  }

  if (mode === 'shift') {
    // The acting user is the agent's owner (`ctx.profileId` = principalId),
    // and shifts are per user — no special-casing for agents.
    const open = await getOpenShift(ctx, ctx.profileId ?? null);
    return json({ mode, shift: open?.shift ?? null, summary: open?.summary ?? null });
  }

  if (mode === 'tickets') {
    const limitParam = Number(url.searchParams.get('limit'));
    const limit = Number.isFinite(limitParam) && limitParam > 0 ? Math.min(limitParam, 50) : 50;
    const tickets = await listTickets(ctx, {
      shiftId: url.searchParams.get('shiftId') ?? undefined,
      limit,
    });
    if (capabilities.can('stock', 'view')) return json({ mode, tickets });
    return json({
      mode,
      stockVisible: false,
      tickets: tickets.map(({ stockWarning: _stockWarning, ...ticket }) => ticket),
    });
  }

  return json({ error: `unknown mode '${mode ?? ''}'` }, { status: 400 });
};
