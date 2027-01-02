import type { RequestHandler } from '@sveltejs/kit';
import { json, error } from '@sveltejs/kit';
import { z } from 'zod';
import { env } from '$env/dynamic/private';
import { parseBody } from '$server/api/validate';
import { getCoreDb } from '$server/db/pg-client';
import { bustFinanceCache } from '$server/services/finance.service';
import { processOrgNotifications } from '$server/services/notif.service';
// Importing the service registers its stk_reorder notif candidate source
// (side effect) — needed here too since this route may cold-start independently
// of the notifications tick route.
import '$server/services/stock.service';
import { physicalCountEventSchema } from '$lib/stock/physical-count-contracts';
import { stockCountReconcileV1 } from '$server/modules/stock-counts.capabilities';

// Loosely typed on purpose — `type` drives the switch below; unknown types are
// forward-compat (200 {ignored:true}), not a validation error. Per-type field
// shape is trusted (this is a bearer-gated server-to-server callback fed only
// by our own emitHubEvent()/hub-events.ts listener, not user input).
const hubEventBody = z.object({ type: z.string(), orgId: z.string() }).passthrough();

/**
 * POST /api/internal/events/handle — callback target for the flows-runner's
 * `hub_events` LISTEN relay (`langgraph-server/src/flow/hub-events.ts`).
 * Same Bearer HUB_API_TOKEN pattern as /api/internal/flows/[id]. The runner
 * may redeliver on reconnect, so every branch here must be idempotent.
 */
export const POST: RequestHandler = async ({ request }) => {
  const authHeader = request.headers.get('Authorization') ?? '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
  // FAIL CLOSED: /api/internal/* bypasses user auth, so an unset HUB_API_TOKEN
  // must refuse rather than admit the internet.
  const expectedToken = env.HUB_API_TOKEN ?? '';
  if (!expectedToken || token !== expectedToken) throw error(401, 'Unauthorized');

  const event = await parseBody(request, hubEventBody);
  const ctx = { db: getCoreDb(), tenantId: event.orgId };

  switch (event.type) {
    case 'stock.physical_count.due':
    case 'stock.physical_count.confirmed':
      if (!physicalCountEventSchema.safeParse(event).success) return json({ ignored: true });
      await stockCountReconcileV1.execute(ctx);
      return json({ ok: true });
    case 'finance.invoices_upserted':
      // Idempotent: invalidateTags just re-clears already-clear cache tags.
      await bustFinanceCache(ctx);
      return json({ ok: true });
    case 'booking.created':
    case 'ticket.status_changed':
    case 'stock.entry_submitted':
      // No dedicated queue table — instant-run the same rule engine the cron
      // tick drains; notifLog's onConflictDoNothing dedup makes a redelivered
      // event (or an overlapping cron pass) a no-op. Also gets stk_reorder an
      // instant nudge instead of waiting for the next tick.
      await processOrgNotifications(ctx, new Date());
      return json({ ok: true });
    default:
      return json({ ignored: true });
  }
};
