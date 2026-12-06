import { gatewayCall } from '$lib/server/gateway-rpc';
import type { CoreCtx } from '$server/auth/core-ctx';
import { getReminderConfig } from './reminder-config.service';

/**
 * Spec 139 §7: the ONE place a reminders-module message leaves the hub (stages and the "no" follow-up).
 * It reads the org's test list itself, so a caller that forgets its own check still cannot reach a
 * phone that is not on the list.
 */

/** Phones in this module are matched on their last 9 digits (as the reply scan does). */
const last9 = (raw: string): string => raw.replace(/\D/g, '').slice(-9);

export const TEST_PHONES_MAX = 20;

/** Digits only, deduped; null when the list is empty. Throws on a phone outside 8-15 digits. */
export function normalizeTestPhones(raw: readonly string[] | null | undefined): string[] | null {
  const out: string[] = [];
  for (const entry of raw ?? []) {
    const digits = entry.replace(/\D/g, '');
    if (!digits) continue;
    if (digits.length < 8 || digits.length > 15) throw new RangeError('invalid_test_phone');
    if (!out.includes(digits)) out.push(digits);
  }
  if (out.length > TEST_PHONES_MAX) throw new RangeError('too_many_test_phones');
  return out.length ? out : null;
}

/** Null or empty list = everyone. Otherwise only a listed phone; an email address never matches. */
export function testListAllows(
  list: readonly string[] | null | undefined,
  to: string | null | undefined,
): boolean {
  if (!list?.length) return true;
  const p = last9(to ?? '');
  return p.length >= 8 && list.some((x) => last9(x) === p);
}

export async function recipientAllowed(ctx: CoreCtx, to: string | null | undefined) {
  return testListAllows((await getReminderConfig(ctx)).testPhones, to);
}

export class ReminderWithheldError extends Error {
  override name = 'ReminderWithheldError';
}

export async function sendReminderMessage(
  ctx: CoreCtx,
  msg: {
    channel: string;
    to: string;
    text: string;
    accountId?: string | null;
    idempotencyKey: string;
  },
): Promise<string | null> {
  if (!(await recipientAllowed(ctx, msg.to))) throw new ReminderWithheldError();
  const res = await gatewayCall<{ messageId?: string; id?: string }>('channels.send', {
    channel: msg.channel,
    to: msg.to,
    text: msg.text,
    ...(msg.accountId ? { accountId: msg.accountId } : {}),
    idempotencyKey: msg.idempotencyKey,
  });
  return res?.messageId ?? res?.id ?? null;
}
