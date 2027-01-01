import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from '@sveltejs/kit';
import { z } from 'zod';
import { getCoreCtx } from '$server/auth/core-ctx';
import { closeBookingShortage } from '$server/services/stock-shortage';

/**
 * POST /api/stock/shortages/[bookingId] — a person settled what a completed appointment was
 * missing. Moves no stock. Capability gate is central: /api/stock → stock:edit.
 */
export const POST: RequestHandler = async ({ locals, params }) => {
  const ctx = await getCoreCtx(locals);
  if (!ctx) throw error(401);
  const id = z.uuid().safeParse(params.bookingId);
  const closed =
    id.success &&
    (await closeBookingShortage(ctx, {
      bookingId: id.data,
      actor: {
        id: ctx.profileId ?? null,
        name: locals.user?.displayName ?? locals.user?.email ?? null,
      },
    }));
  if (!closed) throw error(404, 'no missing stock on this appointment');
  return json({ ok: true });
};
