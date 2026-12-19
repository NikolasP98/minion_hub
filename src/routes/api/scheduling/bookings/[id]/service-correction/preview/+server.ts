import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { parseBody } from '$server/api/validate';
import { correctionTarget } from '$server/services/booking-service-correction.logic';
import { previewBookingServiceCorrection } from '$server/services/booking-service-correction.service';
import { correctionRefusal, noStore, requireCorrectionEditor } from '../_response';

export const POST: RequestHandler = async ({ locals, params, request }) => {
  const ctx = await requireCorrectionEditor(locals);
  const selection = await parseBody(request, correctionTarget);
  try {
    return json(await previewBookingServiceCorrection(ctx, params.id, selection), {
      headers: noStore,
    });
  } catch (cause) {
    return correctionRefusal(cause);
  }
};
