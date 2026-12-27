import { and, eq, inArray, sql } from 'drizzle-orm';
import { withOrgCore } from '$server/db/with-org-core';
import type { CoreCtx } from '$server/auth/core-ctx';
import { schedReminders } from '$server/db/pg-reminders-schema';
import type { ReminderStage } from '$server/db/pg-reminders-schema';
import {
  planStages,
  expandRoles,
  resolveRecipient,
  keywordVerdict,
  confirmCta,
  reminderAsksForAnswer,
} from '$server/scheduling/reminders';
import type { RecipientRole } from '$server/scheduling/reminders';
import {
  getReminderConfig as loadReminderConfig,
  effectiveChannels,
} from './reminder-config.service';
import { orgAllows } from './entitlements.service';

/**
 * Spec 043: for an org without `ai.proactive`, reminders still send but with the plain template, the
 * confirmation prompt and the keyword parser (`personalize` / `inferConfirmation` read as false).
 */
async function getReminderConfig(ctx: CoreCtx) {
  const config = await loadReminderConfig(ctx);
  if (!config.personalize && !config.inferConfirmation) return config;
  if (await orgAllows(ctx.tenantId, 'ai.proactive', 'reminders')) return config;
  return { ...config, personalize: false, inferConfirmation: false };
}
import { composeReminder, inferConfirmationReply } from './reminder-compose';
import type { Classified, ReminderContext, ReplyVerdict } from './reminder-compose';
import { CONFIDENCE_MIN, acted } from '$server/scheduling/reconfirm';
import { agedUnclearVerdicts, lastInboundAt, logVerdict, openCase } from './reconfirm.service';
import { BookingTransitionError, setBookingStatus } from './scheduling-bookings.service';
import {
  ReminderWithheldError,
  sendReminderMessage,
  testListAllows,
  reminderTestPhoneSuffix,
} from './reminder-egress';
import { insertMessages } from './messages.service';
import { dateKeyAddDays, instantDateKey } from '$lib/time/zoned';

export interface ReminderRunResult {
  sent: number;
  failed: number;
  skipped: number;
}

interface CandidateRow {
  id: string;
  start_time: string;
  created_at: string;
  status: string;
  attendee_name: string | null;
  attendee_phone: string | null;
  attendee_email: string | null;
  crm_contact_id: string | null;
  service_title: string;
  staff_name: string | null;
  staff_email: string | null;
  timezone: string;
  opt_out: string;
}

/** Format an appointment start for the recipient, in the resource's timezone. */
function formatWhen(startIso: string, timezone: string, locale: string): string {
  const tag = locale === 'es' ? 'es-PE' : 'en-US';
  try {
    return new Intl.DateTimeFormat(tag, {
      timeZone: timezone,
      weekday: 'long',
      day: 'numeric',
      month: 'long',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(startIso));
  } catch {
    return new Date(startIso).toISOString();
  }
}

/** Today / tomorrow / later for the appointment, by calendar date in the resource's timezone. */
export function dayRelation(
  startIso: string,
  timezone: string,
  now: Date,
): 'today' | 'tomorrow' | 'later' | undefined {
  try {
    const start = instantDateKey(new Date(startIso), timezone);
    const today = instantDateKey(now, timezone);
    if (start === today) return 'today';
    if (start === dateKeyAddDays(today, 1)) return 'tomorrow';
    return 'later';
  } catch {
    return undefined; // unknown timezone: the template names the date only
  }
}

/**
 * Process one org's due reminders. Claims each (booking, stage) by inserting a
 * row first (unique on org+booking+stage) so overlapping ticks never double-send,
 * then composes + sends via the gateway and records the outcome + a ledger entry.
 * A stage past its time (spec 139 §6) is claimed and recorded `skipped` / `late`
 * instead, outside the send budget, so it is never sent on a later tick.
 */
export async function processOrgReminders(
  ctx: CoreCtx,
  now: Date,
  cap = 25,
): Promise<ReminderRunResult> {
  const config = await getReminderConfig(ctx);
  const result: ReminderRunResult = { sent: 0, failed: 0, skipped: 0 };
  if (!config.enabled) return result;
  // Only enabled stages fire; a stage is "enabled" unless explicitly turned off.
  const stages = ((config.stages as ReminderStage[]) ?? []).filter((s) => s.enabled !== false);
  if (!stages.length) return result;
  const channels = effectiveChannels(config);
  if (!channels.length) return result;

  const wanted = stages.flatMap((stage) =>
    channels.flatMap((channel) =>
      expandRoles(stage.recipients).map((role) => ({
        stage: stage.key,
        minutes_before: stage.minutesBefore ?? null,
        channel: channel.channel,
        role,
      })),
    ),
  );
  const boundary = now.toISOString();
  const suffixes = (config.testPhones ?? []).map(reminderTestPhoneSuffix);
  // Match the egress test-list gate before the page limit, otherwise unlisted
  // recipients would indefinitely occupy the page without recording a claim.
  const recipientSuffix = sql`right(regexp_replace(coalesce(case
    when w.role = 'client' then case when w.channel = 'email' then b.attendee_email else b.attendee_phone end
    else case when w.channel = 'email' then r.email else null end
    end, ''), '[^0-9]', '', 'g'), 9)`;
  const testListFilter = suffixes.length
    ? sql`and length(${recipientSuffix}) >= 8 and ${recipientSuffix} in (${sql.join(
        suffixes.map((suffix) => sql`${suffix}`),
        sql`, `,
      )})`
    : sql``;

  // Candidate = active future bookings within a 60-day horizon. The horizon must
  // exceed the widest lead window AND cover the confirmation stage, which fires
  // as soon as a booking exists regardless of how far out it is.
  const candidates = (await withOrgCore(ctx, (tx) =>
    tx.execute(sql`
      select b.id, b.start_time, b.created_at, b.status,
             b.attendee_name, b.attendee_phone, b.attendee_email, b.crm_contact_id,
             et.title as service_title, r.name as staff_name, r.email as staff_email, r.timezone,
             coalesce(c.custom_fields->>'_reminders_opt_out','') as opt_out
      from sched_bookings b
      join sched_event_types et on et.id = b.event_type_id and et.org_id = b.org_id
      join sched_resources r on r.id = b.resource_id and r.org_id = b.org_id
      left join crm_contacts c on c.id = b.crm_contact_id
      where b.org_id = ${ctx.tenantId} and b.status in ('accepted','pending')
        and b.start_time > ${boundary}::timestamptz
        and b.start_time <= ${boundary}::timestamptz + interval '60 days'
        and exists (
          select 1
          from jsonb_to_recordset(${JSON.stringify(wanted)}::jsonb)
            as w(stage text, minutes_before double precision, channel text, role text)
          where (
            (w.minutes_before is null and b.created_at <= ${boundary}::timestamptz)
            or (w.minutes_before is not null
              and b.start_time <= ${boundary}::timestamptz + w.minutes_before * interval '1 minute')
          )
          ${testListFilter}
          and not exists (
            select 1 from sched_reminders handled
            where handled.org_id = b.org_id and handled.booking_id = b.id
              and handled.stage = w.stage and handled.channel = w.channel
              and handled.recipient_role = w.role
          )
        )
      order by b.start_time asc, b.id asc
      limit 200
    `),
  )) as unknown as CandidateRow[];
  if (!candidates.length) return result;

  // Recorded combinations are the durable continuation between ticks: once a
  // page is handled it leaves the due selection, without an in-memory cursor.
  // Already-recorded (stage, channel, role) combos per booking (dedup). With
  // multi-channel/multi-audience fan-out the key spans all three.
  const ids = candidates.map((c) => c.id);
  const recorded = (await withOrgCore(ctx, (tx) =>
    tx
      .select({
        bookingId: schedReminders.bookingId,
        stage: schedReminders.stage,
        channel: schedReminders.channel,
        role: schedReminders.recipientRole,
      })
      .from(schedReminders)
      .where(and(eq(schedReminders.orgId, ctx.tenantId), inArray(schedReminders.bookingId, ids))),
  )) as Array<{ bookingId: string; stage: string; channel: string; role: string }>;
  const doneCombos = new Set<string>();
  for (const r of recorded) doneCombos.add(`${r.bookingId}|${r.stage}|${r.channel}|${r.role}`);

  let budget = cap;
  for (const b of candidates) {
    if (budget <= 0) break;
    // Timing eligibility is per-stage; per-combo dedup is the claim insert below,
    // so pass an empty sent-set and let each (channel, role) claim guard itself.
    const plan = planStages({
      booking: {
        startTime: new Date(b.start_time),
        createdAt: new Date(b.created_at),
        status: b.status,
      },
      stages,
      now,
      sentStageKeys: [],
    });
    const optedOut = Boolean(b.opt_out && b.opt_out !== 'false' && b.opt_out !== '0');
    const contacts = {
      attendeePhone: b.attendee_phone,
      attendeeEmail: b.attendee_email,
      staffPhone: null,
      staffEmail: b.staff_email,
    };

    const work = [
      ...plan.late.map((stage) => ({ stage, late: true })),
      ...plan.send.map((stage) => ({ stage, late: false })),
    ];
    for (const { stage, late } of work) {
      if (budget <= 0) break;
      for (const chan of channels) {
        if (budget <= 0) break;
        for (const role of expandRoles(stage.recipients)) {
          if (budget <= 0) break;
          const comboKey = `${b.id}|${stage.key}|${chan.channel}|${role}`;
          if (doneCombos.has(comboKey)) continue;
          const recipient = resolveRecipient(chan.channel, role as RecipientRole, contacts);
          // Spec 139 §7 test mode: an unlisted recipient is not claimed, so no row and no budget; it gets
          // its stages normally once the list is cleared. `sendReminderMessage` enforces the list again.
          if (!testListAllows(config.testPhones, recipient)) continue;
          // A late skip sends nothing, so it does not use the send budget.
          if (!late) budget -= 1;

          // Claim the (booking, stage, channel, role) slot — skip on race.
          // The insert must be `sending` (DB transition trigger); a late claim is finalised `skipped` below.
          const claimed = await withOrgCore(ctx, (tx) =>
            tx
              .insert(schedReminders)
              .values({
                orgId: ctx.tenantId,
                bookingId: b.id,
                stage: stage.key,
                channel: chan.channel,
                recipientRole: role,
                recipient,
                accountId: chan.accountId ?? null,
                status: 'sending',
              })
              .onConflictDoNothing({
                target: [
                  schedReminders.orgId,
                  schedReminders.bookingId,
                  schedReminders.stage,
                  schedReminders.channel,
                  schedReminders.recipientRole,
                ],
              })
              .returning({ id: schedReminders.id }),
          );
          if (!claimed.length) continue; // already handled

          const finalize = (
            status: string,
            fields: Partial<{ messageId: string; error: string; content: string }>,
          ) =>
            withOrgCore(ctx, (tx) =>
              tx
                .update(schedReminders)
                .set({ status, sentAt: status === 'sent' ? new Date() : null, ...fields })
                .where(
                  and(
                    eq(schedReminders.orgId, ctx.tenantId),
                    eq(schedReminders.bookingId, b.id),
                    eq(schedReminders.stage, stage.key),
                    eq(schedReminders.channel, chan.channel),
                    eq(schedReminders.recipientRole, role),
                    // A claim the stale-send sweep already failed stays failed.
                    eq(schedReminders.status, 'sending'),
                  ),
                ),
            );

          // Past its time (paused tick, or booked too late for this stage): never sent (spec 139 §6).
          if (late) {
            await finalize('skipped', { error: 'late' });
            result.skipped += 1;
            continue;
          }

          // Opt-out only silences the client; staff notifications still go out.
          if ((optedOut && role === 'client') || !recipient) {
            await finalize('skipped', {
              error: optedOut && role === 'client' ? 'opted_out' : 'no_recipient',
            });
            result.skipped += 1;
            continue;
          }

          const ctxMsg: ReminderContext = {
            stage: stage.key,
            attendeeName: role === 'team' ? b.staff_name : b.attendee_name,
            serviceTitle: b.service_title,
            staffName: b.staff_name,
            whenText: formatWhen(b.start_time, b.timezone, config.locale),
            dayRelation: dayRelation(b.start_time, b.timezone, now),
            fromName: config.fromName || 'tu negocio',
            locale: config.locale,
          };
          let text = '';
          try {
            text = await composeReminder(ctxMsg, config.personalize);
            // Pending booking + AI inference OFF + notifying the client → append a
            // deterministic SÍ/NO CTA (after personalization so the keyword scan
            // always has it). With inference ON the LLM reads natural replies.
            if (
              stage.key === 'confirmation' &&
              b.status === 'pending' &&
              role === 'client' &&
              !config.inferConfirmation
            ) {
              text = `${text}\n\n${confirmCta(config.locale)}`;
            }
            const messageId = await sendReminderMessage(ctx, {
              channel: chan.channel,
              to: recipient,
              text,
              accountId: chan.accountId,
              idempotencyKey: `rem-${b.id}-${stage.key}-${chan.channel}-${role}`,
            });
            await finalize('sent', { content: text, ...(messageId ? { messageId } : {}) });
            // Mirror into the messages ledger so the reminder shows in the CRM timeline.
            try {
              await insertMessages(ctx.tenantId, null, [
                {
                  clientId: `rem-${b.id}-${stage.key}-${chan.channel}-${role}`,
                  direction: 'outbound',
                  channel: chan.channel,
                  accountId: chan.accountId ?? null,
                  chatId: null,
                  isGroup: false,
                  senderId: recipient,
                  senderName: ctxMsg.attendeeName,
                  senderHandle: null,
                  isBot: true,
                  content: text,
                  messageId,
                  agentId: 'reminders-agent',
                  sessionKey: null,
                  success: true,
                  error: null,
                  occurredAt: Date.now(),
                  metadata: {
                    bookingId: b.id,
                    stage: stage.key,
                    channel: chan.channel,
                    role,
                    kind: 'reminder',
                  },
                },
              ]);
            } catch (e) {
              console.error('[reminders] ledger insert failed', b.id, stage.key, errName(e));
            }
            result.sent += 1;
          } catch (e) {
            // The list changed during the tick: the gate refused what the check above allowed.
            if (e instanceof ReminderWithheldError) {
              await finalize('skipped', { error: 'test_mode' });
              result.skipped += 1;
              continue;
            }
            const msg = e instanceof Error ? e.message : String(e);
            console.error(
              '[reminders] send failed',
              b.id,
              stage.key,
              chan.channel,
              role,
              errName(e),
            );
            // TODO(handoff): spec 139 §6 - a failed send is never retried; staff get the `reminders.send_failed`
            // inbox notice instead. A capped retry (before the stage turns late) is open in the same proposal.
            await finalize('failed', {
              error: msg.slice(0, 500),
              ...(text ? { content: text } : {}),
            });
            result.failed += 1;
          }
        }
      }
    }
  }
  return result;
}

export interface ConfirmScanResult {
  /** A `pending` booking the client confirmed (now `accepted`). */
  confirmed: number;
  /** Reconfirmation cases opened (a negation, or an unclear answer nobody clarified). */
  opened: number;
  /** Replies logged as unclear (including a negation below the confidence floor). */
  unclear: number;
}

interface ScanRow {
  id: string;
  start_time: string;
  status: string;
  attendee_name: string | null;
  crm_contact_id: string | null;
  group_id: string | null;
  service_title: string;
  timezone: string;
  channel: string;
  recipient: string;
  reminder_text: string | null;
  stage: string;
  rem_at: string;
  account_id: string | null;
}

interface ScanMsg {
  id: string;
  content: string | null;
  at: number;
}

const phone9 = (raw: string): string => raw.replace(/\D/g, '').slice(-9);
const msgAfter = (m: ScanMsg, c: { at: Date; id: string | null }) =>
  m.at > c.at.getTime() || (m.at === c.at.getTime() && c.id !== null && m.id > c.id);

/**
 * Attribute each client message to ONE booking of a (phone, account) group: the booking whose
 * latest client reminder was sent closest before the message, ties broken by the nearest
 * upcoming start. A message only counts while no non-reminder outbound message (staff or agent)
 * was sent in the chat after that reminder: past it the chat is a conversation, not a reply.
 */
export function attributeReplies(
  group: Array<Pick<ScanRow, 'id' | 'start_time' | 'rem_at'>>,
  inbound: ScanMsg[],
  outboundAt: number[],
  now: number,
): Map<string, ScanMsg[]> {
  const out = new Map<string, ScanMsg[]>();
  const rank = (b: { start_time: string }) => {
    const s = new Date(b.start_time).getTime();
    return s >= now ? s - now : Number.MAX_SAFE_INTEGER / 2 + (now - s); // upcoming first, nearest first
  };
  for (const m of inbound) {
    const open = group
      .filter((b) => new Date(b.rem_at).getTime() <= m.at)
      .sort(
        (a, b) =>
          new Date(b.rem_at).getTime() - new Date(a.rem_at).getTime() ||
          rank(a) - rank(b) ||
          a.id.localeCompare(b.id),
      );
    const b = open[0];
    if (!b) continue;
    const remAt = new Date(b.rem_at).getTime();
    if (outboundAt.some((o) => o > remAt && o < m.at)) continue;
    out.set(b.id, [...(out.get(b.id) ?? []), m]);
  }
  return out;
}

/**
 * Spec 139: read client replies to a sent reminder and act on what they mean.
 *
 * - Scope: `pending` or `accepted` bookings that got a client reminder in the last 7 days.
 * - Candidates sharing a phone and account form a group; each one-to-one WhatsApp reply is
 *   attributed to ONE booking of the group (`attributeReplies`) and read once.
 * - A reply is read when it is newer than the booking's cursor `(inbound_at, message id)`;
 *   the classifier then sees the last 10 replies since the reminder, not only the new ones.
 * - yes on a `pending` booking that has not started -> `accepted`. A confident negation opens a
 *   reconfirmation case and changes nothing else: no cancel, no stock release, no package
 *   hand-back, no message to the client.
 * - Below `CONFIDENCE_MIN` a verdict is logged as given and acted on as unclear.
 */
export async function scanConfirmationReplies(
  ctx: CoreCtx,
  now: Date,
  /** Only the groups with these phones (last 9 digits): the reply-driven scan from message ingest. */
  only?: { phones9: string[] },
): Promise<ConfirmScanResult> {
  const config = await getReminderConfig(ctx);
  const result: ConfirmScanResult = { confirmed: 0, opened: 0, unclear: 0 };
  if (!config.enabled) return result;

  const candidates = (await withOrgCore(ctx, (tx) =>
    tx.execute(sql`
      select b.id, b.start_time, b.status, b.attendee_name, b.crm_contact_id,
             b.metadata->>'groupId' as group_id, et.title as service_title, r.timezone,
             rem.channel, rem.recipient, rem.content as reminder_text, rem.stage,
             rem.sent_at as rem_at, rem.account_id
      from sched_bookings b
      join lateral (
        select channel, recipient, content, stage, sent_at, account_id from sched_reminders
        where booking_id = b.id and org_id = b.org_id and status = 'sent'
          and recipient_role = 'client' and channel = 'whatsapp' and recipient is not null
          and sent_at > now() - interval '7 days'
        order by sent_at desc limit 1
      ) rem on true
      join sched_event_types et on et.id = b.event_type_id and et.org_id = b.org_id
      join sched_resources r on r.id = b.resource_id and r.org_id = b.org_id
      where b.org_id = ${ctx.tenantId} and b.status in ('pending','accepted')
        and b.start_time > now() - interval '1 day'
        -- A booking with an open follow-up case: the client's messages are answers to the agent (read by
        -- advanceAnswers) or staff's to handle, never a reply to the reminder. No yes-confirm, no paid read.
        -- Once staff closed or changed that case (attended, moved, closed booking), replies to the same reminder
        -- stay staff's: only a newer reminder, or a case the agent closed itself, reopens the scan.
        and not exists (
          select 1 from sched_reconfirm_cases oc
          where oc.org_id = b.org_id
            and (oc.booking_id = b.id or oc.subject_key = coalesce(b.metadata->>'groupId', b.id::text))
            and (oc.closed_at is null or (oc.close_action <> 'agent' and oc.opened_at > rem.sent_at)))
      order by b.start_time asc
      limit 100
    `),
  )) as unknown as ScanRow[];
  if (!candidates.length) return result;

  const cursor = await lastInboundAt(
    ctx,
    candidates.map((c) => c.id),
  );
  // TODO(handoff): spec 139 - a reminder row without `account_id` (legacy rows, or sent on the gateway
  // default account) falls back to the config's channel account. Drop the fallback once old rows age out.
  const configAccount =
    effectiveChannels(config).find((c) => c.channel === 'whatsapp')?.accountId ?? null;

  const groups = new Map<string, { p9: string; accountId: string | null; rows: ScanRow[] }>();
  for (const b of candidates) {
    const p9 = phone9(b.recipient);
    if (p9.length < 8) continue;
    if (only && !only.phones9.includes(p9)) continue;
    const accountId = b.account_id ?? configAccount;
    const key = `${b.channel}|${p9}|${accountId ?? ''}`;
    const g = groups.get(key) ?? { p9, accountId, rows: [] };
    g.rows.push(b);
    groups.set(key, g);
  }

  for (const g of groups.values()) {
    try {
      await scanGroup(ctx, now, config, g, cursor, result);
    } catch (e) {
      // One group failing must not stop the org's scan. Names only: no phones, no message text.
      console.error(
        '[reminders] reply scan failed for a booking group',
        g.rows.map((r) => r.id),
        errName(e),
      );
    }
  }

  // An unclear answer nobody clarified within the wait time goes to staff (spec section 4),
  // but only when the reminder actually asked the client for an answer.
  const asked = candidates.filter(
    (c) =>
      (!only || only.phones9.includes(phone9(c.recipient))) &&
      reminderAsksForAnswer(c.stage, c.reminder_text),
  );
  const aged = await agedUnclearVerdicts(
    ctx,
    asked.map((c) => c.id),
    new Date(now.getTime() - config.negationWaitHours * 3_600_000),
    CONFIDENCE_MIN,
  );
  const byId = new Map(asked.map((c) => [c.id, c]));
  for (const a of aged) {
    const b = byId.get(a.bookingId);
    if (!b) continue;
    try {
      const opened = await openCase(ctx, {
        bookingId: b.id,
        subjectKey: b.group_id ?? b.id,
        contactId: b.crm_contact_id,
        channel: b.channel,
        accountId: b.account_id ?? configAccount,
        recipient: b.recipient,
        result: 'unclear',
        verdict: a.verdict,
        texts: a.texts,
        inboundAt: a.inboundAt,
      });
      if (opened.created) result.opened += 1;
    } catch (e) {
      console.error('[reminders] unclear escalation failed for booking', b.id, errName(e));
    }
  }
  return result;
}

/** Error name and driver code only: a message can carry query params (phones, text). */
const errName = (e: unknown) => {
  if (!(e instanceof Error)) return 'unknown';
  const code = (e.cause as { code?: string } | undefined)?.code;
  return code ? `${e.name} ${code}` : e.name;
};

async function scanGroup(
  ctx: CoreCtx,
  now: Date,
  config: Awaited<ReturnType<typeof getReminderConfig>>,
  g: { p9: string; accountId: string | null; rows: ScanRow[] },
  cursor: Map<string, { at: Date; id: string | null; closedAt?: Date | null }>,
  result: ConfirmScanResult,
): Promise<void> {
  const channel = g.rows[0]!.channel;
  const since = new Date(
    Math.min(...g.rows.map((r) => new Date(r.rem_at).getTime())),
  ).toISOString();
  const acct = g.accountId ? sql`and account_id = ${g.accountId}` : sql``;
  // Lower bound from the cursors: every booking of the group has been read up to here, so older
  // messages are never needed (a booking without a cursor needs everything since its reminder).
  const cursors = g.rows.map((r) => cursor.get(r.id)?.at.getTime());
  const from = cursors.every((c) => c !== undefined)
    ? new Date(
        Math.max(new Date(since).getTime(), Math.min(...(cursors as number[]))),
      ).toISOString()
    : since;
  // One-to-one client messages only (groups are never a reminder reply).
  const inbound = (
    (await withOrgCore(ctx, (tx) =>
      tx.execute(sql`
        select id, content, occurred_at from messages_for_actions
        where org_id = ${ctx.tenantId} and direction = 'inbound' and channel = ${channel}
          and coalesce(is_group, false) = false
          and right(regexp_replace(coalesce(sender_id,''),'\\D','','g'), 9) = ${g.p9}
          and occurred_at > ${since}::timestamptz and occurred_at >= ${from}::timestamptz
          ${acct}
        order by occurred_at desc, id desc
        limit 50
      `),
    )) as unknown as Array<{ id: string; content: string | null; occurred_at: string | Date }>
  )
    .map((m) => ({
      id: String(m.id),
      content: m.content?.trim() || null,
      at: new Date(m.occurred_at).getTime(),
    }))
    .reverse(); // newest 50, back to oldest first
  if (!inbound.length) return;

  // Outbound messages in the same chat that are not our own reminders. The ledger cannot yet tell a
  // bot reply from staff (see TODO), so ANY such message ends the reminder-reply window.
  // TODO(handoff): spec 139 - `messages.is_bot` is not set reliably on gateway outbound rows. Narrow this
  // to non-bot outbound (so an agent's own reply does not close the window) once the gateway marks them.
  const outbound = (
    (await withOrgCore(ctx, (tx) =>
      tx.execute(sql`
        select o.occurred_at from messages_for_actions o
        where o.org_id = ${ctx.tenantId} and o.direction = 'outbound' and o.channel = ${channel}
          and coalesce(o.is_group, false) = false
          and (right(regexp_replace(coalesce(o.chat_id,''),'\\D','','g'), 9) = ${g.p9}
            or right(regexp_replace(coalesce(o.sender_id,''),'\\D','','g'), 9) = ${g.p9})
          and o.occurred_at > ${since}::timestamptz
          and coalesce(o.metadata->>'kind','') not in ('reminder','reconfirm')
          and coalesce(o.agent_id,'') <> 'reminders-agent'
          and not exists (
            select 1 from sched_reminders x
            where x.org_id = o.org_id and x.recipient_role = 'client'
              and ((x.message_id is not null and x.message_id = o.message_id) or x.content = o.content))
          and not exists (
            select 1 from sched_reconfirm_events e
            where e.org_id = o.org_id and e.kind = 'agent_message' and e.content = o.content)
          ${g.accountId ? sql`and o.account_id = ${g.accountId}` : sql``}
        order by o.occurred_at asc
        limit 50
      `),
    )) as unknown as Array<{ occurred_at: string | Date }>
  ).map((o) => new Date(o.occurred_at).getTime());

  const attributed = attributeReplies(g.rows, inbound, outbound, now.getTime());
  for (const b of g.rows) {
    const mine = attributed.get(b.id);
    const seen = cursor.get(b.id);
    if (!mine?.length) continue;
    // Only a NEW message can decide: newer than the cursor and than the last case's close. The
    // last 10 messages stay as context for the classifier.
    const closedAt = seen?.closedAt?.getTime() ?? 0;
    const isNew = (m: ScanMsg) => m.at > closedAt && (!seen || msgAfter(m, seen));
    const window = mine.slice(-10).filter((m) => m.content);
    const fresh = window.filter(isNew);
    if (!fresh.length) continue;
    const last = mine[mine.length - 1]!;
    await actOnReplies(
      ctx,
      now,
      config,
      b,
      g.accountId,
      window.map((m) => m.content!),
      fresh.map((m) => m.content!),
      new Date(last.at),
      last.id,
      result,
    );
  }
}

async function actOnReplies(
  ctx: CoreCtx,
  now: Date,
  config: Awaited<ReturnType<typeof getReminderConfig>>,
  b: ScanRow,
  accountId: string | null,
  texts: string[],
  newTexts: string[],
  inboundAt: Date,
  inboundMessageId: string,
  result: ConfirmScanResult,
): Promise<void> {
  let classified: Classified<ReplyVerdict>;
  if (config.inferConfirmation) {
    classified = await inferConfirmationReply(texts, {
      serviceTitle: b.service_title,
      whenText: formatWhen(b.start_time, b.timezone, config.locale),
      locale: config.locale,
      reminderText: b.reminder_text,
      newCount: newTexts.length,
    });
  } else {
    // Keyword path: the most recent decisive NEW reply wins (final intent); context never decides.
    classified = { verdict: 'unclear', confidence: 0, via: 'keyword' };
    for (const t of newTexts) {
      const k = keywordVerdict(t);
      if (k.verdict !== 'unclear') classified = k;
    }
  }
  const verdict = acted(classified);
  const log = { bookingId: b.id, verdict: classified, texts, inboundAt, inboundMessageId };

  if (verdict === 'yes') {
    // A started appointment is never confirmed after the fact (master's rule); the yes is only logged.
    if (b.status === 'pending' && new Date(b.start_time).getTime() > now.getTime()) {
      try {
        await setBookingStatus(ctx, b.id, 'accepted');
      } catch (e) {
        // Closed after the scan selected it (staff acted while we read replies): the closed
        // status stands, so nothing is counted or logged on the contact.
        if (!(e instanceof BookingTransitionError)) throw e;
        console.warn('[reminders] reply ignored, booking already closed', b.id, e.name);
        await logVerdict(ctx, log);
        return;
      }
      result.confirmed += 1;
      await logContactActivity(
        ctx,
        b,
        'booking_confirmed',
        'Appointment confirmed by reply',
        classified,
      );
    }
    await logVerdict(ctx, log);
  } else if (verdict === 'negation') {
    const opened = await openCase(ctx, {
      bookingId: b.id,
      subjectKey: b.group_id ?? b.id,
      contactId: b.crm_contact_id,
      channel: b.channel,
      accountId,
      recipient: b.recipient,
      // A reply after the start is still opened (staff should know) but marked as late.
      result: inboundAt.getTime() >= new Date(b.start_time).getTime() ? 'late_reply' : null,
      verdict: classified,
      texts,
      inboundAt,
      inboundMessageId,
    });
    if (opened.created) {
      result.opened += 1;
      await logContactActivity(
        ctx,
        b,
        'booking_reconfirm',
        'Dijo que no puede asistir; en seguimiento',
        classified,
      );
    }
  } else {
    await logVerdict(ctx, log);
    result.unclear += 1;
  }
}

/** Log to the contact timeline (best-effort). */
async function logContactActivity(
  ctx: CoreCtx,
  b: Pick<ScanRow, 'id' | 'crm_contact_id'>,
  kind: 'booking_confirmed' | 'booking_reconfirm',
  body: string,
  classified: Classified<ReplyVerdict>,
): Promise<void> {
  if (!b.crm_contact_id) return;
  try {
    await withOrgCore(ctx, (tx) =>
      tx.execute(sql`
        insert into crm_activities (org_id, contact_id, kind, body, data)
        values (${ctx.tenantId}, ${b.crm_contact_id}, ${kind}, ${body},
          ${JSON.stringify({ bookingId: b.id, via: classified.via === 'jev' ? 'ai_inference' : 'keyword' })}::jsonb)
      `),
    );
  } catch (e) {
    console.error('[reminders] reply activity log failed', b.id, errName(e));
  }
}

export interface ReminderActivityItem {
  id: string;
  bookingId: string;
  stage: string;
  status: string;
  recipient: string | null;
  serviceTitle: string | null;
  startTime: string | null;
  createdAt: string;
  error: string | null;
}

export interface ReminderActivity {
  counts: { sent: number; failed: number; skipped: number };
  recent: ReminderActivityItem[];
}

/** Agent status: lifetime-ish counts (last 30d) + the recent activity feed. */
export async function getReminderActivity(ctx: CoreCtx, limit = 30): Promise<ReminderActivity> {
  return withOrgCore(ctx, async (tx) => {
    const counts = (await tx.execute(sql`
      select
        count(*) filter (where status = 'sent') as sent,
        count(*) filter (where status = 'failed') as failed,
        count(*) filter (where status = 'skipped') as skipped
      from sched_reminders
      where org_id = ${ctx.tenantId} and created_at > now() - interval '30 days'
    `)) as unknown as Array<Record<string, unknown>>;
    const recent = (await tx.execute(sql`
      select rem.id, rem.booking_id, rem.stage, rem.status, rem.recipient, rem.error,
             rem.created_at, b.title as service_title, b.start_time
      from sched_reminders rem
      left join sched_bookings b on b.id = rem.booking_id
      where rem.org_id = ${ctx.tenantId}
      order by rem.created_at desc
      limit ${Math.min(limit, 100)}
    `)) as unknown as Array<Record<string, unknown>>;
    const c = counts[0] ?? {};
    return {
      counts: {
        sent: Number(c.sent ?? 0),
        failed: Number(c.failed ?? 0),
        skipped: Number(c.skipped ?? 0),
      },
      recent: recent.map((r) => ({
        id: String(r.id),
        bookingId: String(r.booking_id),
        stage: String(r.stage),
        status: String(r.status),
        recipient: r.recipient != null ? String(r.recipient) : null,
        serviceTitle: r.service_title != null ? String(r.service_title) : null,
        startTime: r.start_time != null ? String(r.start_time) : null,
        createdAt: String(r.created_at),
        error: r.error != null ? String(r.error) : null,
      })),
    };
  });
}
