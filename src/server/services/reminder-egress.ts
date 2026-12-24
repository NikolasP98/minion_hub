import { resolveOrgGatewayRpc } from '$lib/server/gateway-rpc';
import type { CoreCtx } from '$server/auth/core-ctx';
import { getReminderConfig } from './reminder-config.service';
import { readOrgChannelCatalog } from './crm-channels.service';

/**
 * Spec 139 §7: the ONE place a reminders-module message leaves the hub (stages and the "no" follow-up).
 * It reads the org's test list itself, so a caller that forgets its own check still cannot reach a
 * phone that is not on the list.
 */

/** Phones in this module are matched on their last 9 digits (as the reply scan does). */
export const reminderTestPhoneSuffix = (raw: string): string => raw.replace(/\D/g, '').slice(-9);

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
  const p = reminderTestPhoneSuffix(to ?? '');
  return p.length >= 8 && list.some((x) => reminderTestPhoneSuffix(x) === p);
}

export async function recipientAllowed(ctx: CoreCtx, to: string | null | undefined) {
  return testListAllows((await getReminderConfig(ctx)).testPhones, to);
}

export class ReminderWithheldError extends Error {
  override name = 'ReminderWithheldError';
}

/** Safe to record in reminder activity. Never include credentials or full numbers. */
export class ReminderSenderUnavailableError extends Error {
  override name = 'ReminderSenderUnavailableError';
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
  const accountId = msg.accountId?.trim();
  if (!accountId) {
    throw new ReminderSenderUnavailableError(
      'No reminder sender is selected. Select an organization-tagged sender in Reminders.',
    );
  }

  // The booking worker has no request, and reminder settings always refer to prd.
  // Check the saved account and send to the same lease holder, even if the lease moves.
  const gateway = await resolveOrgGatewayRpc(ctx.tenantId, 'prd').catch((cause: unknown) => {
    throw new ReminderSenderUnavailableError(
      'No production gateway could be resolved for this organization. No reminder was sent.',
      { cause },
    );
  });
  const catalog = await readOrgChannelCatalog(ctx.tenantId, gateway.call).catch(
    (cause: unknown) => {
      throw new ReminderSenderUnavailableError(
        'Could not verify the reminder sender on this organization’s production gateway.',
        { cause },
      );
    },
  );
  const sender = catalog.accounts.find(
    (a) => a.channel === msg.channel && a.accountId === accountId,
  );
  const ending =
    msg.channel === 'whatsapp' && /^\+?\d{8,15}$/.test(accountId)
      ? ` ending ${accountId.slice(-3)}`
      : '';
  if (!sender) {
    const tag = /^[a-z0-9-]+$/.test(msg.channel) ? msg.channel : '<channel>';
    throw new ReminderSenderUnavailableError(
      `The configured reminder sender${ending} is missing or has no tag for this organization. If it belongs to this organization, add the org ID to channels.accountOrgs.${tag}[<exact account ID>].`,
    );
  }
  if (!sender.enabled || sender.linked === false) {
    throw new ReminderSenderUnavailableError(
      `The configured reminder sender${ending} is disabled or not linked. Check the sender in Channels.`,
    );
  }
  const res = await gateway.call<{ messageId?: string; id?: string }>('channels.send', {
    channel: msg.channel,
    to: msg.to,
    text: msg.text,
    accountId: sender.accountId,
    idempotencyKey: msg.idempotencyKey,
  });
  return res?.messageId ?? res?.id ?? null;
}
