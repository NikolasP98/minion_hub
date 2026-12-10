import { error, json } from '@sveltejs/kit';
import { ZodError } from 'zod';
import { getCoreCtx } from '$server/auth/core-ctx';
import { requireOrgCapability } from '$server/services/rbac.service';
import { BookingCorrectionError } from '$server/services/booking-service-correction.logic';
import { CorrectionError } from '$server/services/stock-corrections.logic';
import * as m from '$lib/paraglide/messages';

export const noStore = { 'cache-control': 'no-store' };

export async function requireCorrectionEditor(locals: App.Locals) {
  await requireOrgCapability(locals, 'scheduling', 'edit');
  const ctx = await getCoreCtx(locals);
  if (!ctx) throw error(401);
  return ctx;
}

export function correctionRefusal(cause: unknown) {
  if (cause instanceof ZodError)
    return json(
      { error: 'invalid_request', message: m.sched_correction_error_invalid() },
      { status: 400, headers: noStore },
    );
  if (cause instanceof CorrectionError && cause.code === 'invalid_request')
    return json(
      { error: cause.code, message: m.sched_correction_error_invalid() },
      { status: 400, headers: noStore },
    );
  if (
    cause instanceof CorrectionError &&
    (cause.code === 'forbidden' ||
      cause.code === 'policy_unverified' ||
      cause.code === 'unavailable')
  ) {
    const status = cause.code === 'forbidden' ? 403 : cause.code === 'unavailable' ? 503 : 409;
    return json(
      {
        error: cause.code,
        message:
          cause.code === 'forbidden'
            ? m.sched_correction_error_forbidden()
            : m.sched_correction_error_manual(),
      },
      { status, headers: noStore },
    );
  }
  if (!(cause instanceof BookingCorrectionError)) throw cause;
  const status =
    cause.code === 'not_found'
      ? 404
      : cause.code === 'needs_manager' || cause.code === 'forbidden'
        ? 403
        : 409;
  const messages = {
    not_found: m.sched_correction_error_not_found,
    forbidden: m.sched_correction_error_forbidden,
    stale_preview: m.sched_correction_error_stale,
    already_corrected: m.sched_correction_error_already,
    key_reuse: m.sched_correction_error_stale,
    period_locked: m.sched_correction_error_period,
    record_locked: m.sched_correction_error_lock,
    needs_manager: m.sched_correction_error_manager,
    negative_stock: m.sched_correction_error_stock,
    choice_required: m.sched_correction_error_choice,
    line_not_linkable: m.sched_correction_error_link,
    same_service: m.sched_correction_error_same,
    replacement_not_eligible: m.sched_correction_error_replacement,
    price_change_not_allowed: m.sched_correction_error_price,
    manual_review: m.sched_correction_error_manual,
  } satisfies Record<BookingCorrectionError['code'], () => string>;
  return json(
    {
      error: cause.code,
      message: messages[cause.code](),
      detail: cause.detail,
      ...(cause.recipePrompts.length ? { recipePrompts: cause.recipePrompts } : {}),
    },
    { status, headers: noStore },
  );
}
