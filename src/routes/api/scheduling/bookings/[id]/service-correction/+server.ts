import { error, json } from '@sveltejs/kit';
import { z } from 'zod';
import type { RequestHandler } from './$types';
import { parseBody } from '$server/api/validate';
import { requireSchedulingRead } from '$server/auth/scheduling-read';
import {
  applyBookingServiceCorrection,
  readBookingServiceCorrectionReceipt,
} from '$server/services/booking-service-correction.service';
import { correctionTarget } from '$server/services/booking-service-correction.logic';
import { correctionRefusal, noStore, requireCorrectionEditor } from './_response';

const command = z.strictObject({
  selection: correctionTarget,
  operationKey: z.uuid(),
  previewHash: z.string().regex(/^[a-f0-9]{64}$/),
  reason: z.string().trim().min(1).max(1000),
});

export const POST: RequestHandler = async ({ locals, params, request }) => {
  const ctx = await requireCorrectionEditor(locals);
  const input = await parseBody(request, command);
  try {
    return json(
      await applyBookingServiceCorrection(ctx, params.id, input, {
        id: ctx.profileId ?? null,
        name: locals.user?.displayName ?? null,
      }),
      { headers: noStore },
    );
  } catch (cause) {
    return correctionRefusal(cause);
  }
};

export const GET: RequestHandler = async ({ locals, params, url }) => {
  const ctx = await requireSchedulingRead(locals);
  const bookingId = z.uuid().safeParse(params.id);
  const receiptId = z.uuid().safeParse(url.searchParams.get('receiptId'));
  if (!bookingId.success || !receiptId.success) throw error(400, 'invalid receipt reference');
  const receipt = await readBookingServiceCorrectionReceipt(ctx, bookingId.data, receiptId.data);
  if (!receipt) throw error(404);
  return json(receipt, { headers: noStore });
};
