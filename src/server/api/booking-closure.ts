import { json } from '@sveltejs/kit';
import { z } from 'zod';
import * as m from '$lib/paraglide/messages';
import type { BookingClosedError } from '$server/scheduling/booking-closures';

export const confirmedClosureIdsSchema = z.array(z.string().uuid()).optional();

/** Call only after the booking route has authorized the staff mutation. */
export function staffClosureConfirmation(locals: App.Locals, ids: string[] | undefined) {
  return locals.user && !locals.serverId ? ids : undefined;
}

export function staffClosureRefusal(cause: BookingClosedError) {
  return json(
    { code: cause.code, message: m.cal_closure_title(), closures: cause.closures },
    { status: 409 },
  );
}
