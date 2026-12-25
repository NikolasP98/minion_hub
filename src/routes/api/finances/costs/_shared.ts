import { json } from '@sveltejs/kit';
import { z } from 'zod';
import {
  CostError,
  type CostActor,
  type CostErrorCode,
} from '$server/services/finance-costs.service';
import { guarded } from '$server/services/guarded-query';
import type { CoreCtx } from '$server/auth/core-ctx';

const STATUS: Record<CostErrorCode, number> = {
  invalid_cost: 400,
  invalid_types: 400,
  invalid_source: 400,
  type_in_use: 409,
  period_locked: 409,
  stale: 409,
  till_off: 409,
  not_found: 404,
};

/** Runs a call and answers a CostError as `{error, code, month?}`. `guarded` keeps salaries, which
 *  a driver error carries as SQL parameters, out of the logs. */
export function costCall(work: () => Promise<Response>): Promise<Response> {
  return guarded('finance-costs', async () => {
    try {
      return await work();
    } catch (e) {
      if (!(e instanceof CostError)) throw e;
      return json({ error: e.message, code: e.code, month: e.month }, { status: STATUS[e.code] });
    }
  });
}

export const costActor = (ctx: CoreCtx, locals: App.Locals): CostActor => ({
  id: ctx.profileId ?? null,
  name: locals.user?.displayName ?? locals.user?.email ?? null,
});

export const costFields = z.object({
  typeId: z.string().min(1).max(60),
  cadence: z.enum(['once', 'monthly']),
  amount: z.number().finite(),
  coversFrom: z.string().max(10),
  coversTo: z.string().max(10).nullable().default(null),
  note: z.string().max(500).nullable().default(null),
});
