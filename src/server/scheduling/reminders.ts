import type { ReminderStage } from '$server/db/pg-reminders-schema';
import type { Classified } from '$server/services/reminder-compose';

/**
 * Pure reminder-scheduling engine. Given a booking, the org's configured stages,
 * "now", and which stages already fired, decide which stages are due RIGHT NOW
 * and which are past their time. No DB/IO — fully unit-tested. Recomputed every
 * tick from booking.startTime, so reschedules self-correct. A stage whose time
 * has passed (the tick was paused, or the booking was made too late for it) is
 * `late`: the caller records it as skipped and never sends it (spec 139 §6).
 */

const MS_PER_MIN = 60_000;

/** A time-based stage stays on time for this share of its lead time after it opens (24h → 4 h, 2h → 30 min). */
export const LATE_GRACE_RATIO = 0.25;
/** Bounds on that grace, in minutes: a short lead time still gets a few ticks, a long one is never sent days late. */
export const LATE_GRACE_MIN_MINUTES = 10;
export const LATE_GRACE_MAX_MINUTES = 240;
/** The confirmation ("quedó agendada") is on time only while the booking is at most this old. */
export const CONFIRMATION_MAX_AGE_MINUTES = 360;

/** Minutes after a time-based stage opens during which it is still sent. */
export function lateGraceMinutes(minutesBefore: number): number {
  return Math.min(
    LATE_GRACE_MAX_MINUTES,
    Math.max(LATE_GRACE_MIN_MINUTES, minutesBefore * LATE_GRACE_RATIO),
  );
}

/** Statuses that still warrant reminders. */
const ACTIVE_STATUSES = new Set(['accepted', 'pending']);

export interface ReminderBooking {
  startTime: Date;
  createdAt: Date;
  status: string;
}

export interface DueStagesInput {
  booking: ReminderBooking;
  stages: ReminderStage[];
  now: Date;
  /** Stage keys already recorded for this booking (sent OR skipped — never resend). */
  sentStageKeys: Set<string> | string[];
}

export interface StagePlan {
  /** On time: send now. */
  send: ReminderStage[];
  /** Due but past its time: record as skipped, never send. */
  late: ReminderStage[];
}

/**
 * Which stages of `booking` to send at `now`, and which are past their time.
 * - confirmation: once the booking exists, while the booking is at most
 *   `CONFIRMATION_MAX_AGE_MINUTES` old; older → late.
 * - time-based (minutesBefore): from `start − minutesBefore` for
 *   `lateGraceMinutes(minutesBefore)`; after that → late.
 * Nothing is sent or marked late for an appointment that has started (the tick
 * no longer selects it) or a booking that is no longer active.
 */
export function planStages(input: DueStagesInput): StagePlan {
  const { booking, stages, now } = input;
  const plan: StagePlan = { send: [], late: [] };
  if (!ACTIVE_STATUSES.has(booking.status)) return plan;

  const sent =
    input.sentStageKeys instanceof Set ? input.sentStageKeys : new Set(input.sentStageKeys);
  const nowMs = now.getTime();
  const startMs = booking.startTime.getTime();

  // Never send for an appointment that has already started/passed.
  if (nowMs >= startMs) return plan;

  for (const stage of stages) {
    if (sent.has(stage.key)) continue;

    if (stage.minutesBefore == null) {
      // Booking-time stage (confirmation): due once the booking exists, on time while it is fresh.
      const createdMs = booking.createdAt.getTime();
      if (nowMs < createdMs) continue;
      (nowMs - createdMs <= CONFIRMATION_MAX_AGE_MINUTES * MS_PER_MIN ? plan.send : plan.late).push(
        stage,
      );
      continue;
    }

    // Time-based: due once the lead window has opened, on time for the grace that follows.
    const fireAt = startMs - stage.minutesBefore * MS_PER_MIN;
    if (nowMs < fireAt) continue;
    const lateAt = fireAt + lateGraceMinutes(stage.minutesBefore) * MS_PER_MIN;
    (nowMs <= lateAt ? plan.send : plan.late).push(stage);
  }
  return plan;
}

/** The stages to send for `booking` at `now` (the on-time half of `planStages`). */
export function dueStages(input: DueStagesInput): ReminderStage[] {
  return planStages(input).send;
}

/** The widest lead window (minutes) across configured stages — bounds the
 *  tick's booking lookahead. */
export function maxLeadMinutes(stages: ReminderStage[]): number {
  let max = 0;
  for (const s of stages)
    if (s.minutesBefore != null && s.minutesBefore > max) max = s.minutesBefore;
  return max;
}

// ── Channel-agnostic recipient routing ──────────────────────────────────────

export type RecipientRole = 'client' | 'team';

/** Expand a stage's audience into the concrete roles to send to. */
export function expandRoles(recipients: ReminderStage['recipients']): RecipientRole[] {
  if (recipients === 'team') return ['team'];
  if (recipients === 'both') return ['client', 'team'];
  return ['client'];
}

/** Channels addressed by an email identity rather than a phone/jid one. */
const EMAIL_CHANNELS = new Set(['email']);

export interface RecipientContacts {
  attendeePhone: string | null;
  attendeeEmail: string | null;
  staffPhone: string | null;
  staffEmail: string | null;
}

/**
 * Resolve the destination address for a (channel, role). Returns null when the
 * party has no identity reachable on that channel (e.g. a phone-only channel for
 * a staff member with only an email) → the caller records a graceful skip.
 */
export function resolveRecipient(
  channel: string,
  role: RecipientRole,
  c: RecipientContacts,
): string | null {
  const byEmail = EMAIL_CHANNELS.has(channel);
  const pick =
    role === 'client'
      ? byEmail
        ? c.attendeeEmail
        : c.attendeePhone
      : byEmail
        ? c.staffEmail
        : c.staffPhone;
  return pick?.trim() || null;
}

// ── Confirmation replies (agent OFF: keyword match) ──────────────────────────

/** The "reply SÍ/NO" call-to-action appended to a pending booking's confirmation
 *  when AI inference is OFF (so the keyword scan has something deterministic). */
// Spec 139: a "NO" never cancels (it opens a follow-up), so the text must not promise a cancel.
export function confirmCta(locale: string): string {
  return locale === 'en'
    ? "Reply YES to confirm or NO if you can't make it."
    : 'Responde SÍ para confirmar o NO si no podrás venir.';
}

const norm = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '') // strip accents (sí → si)
    .replace(/[^a-z0-9\s]/g, ' ');
const YES_TOKENS = new Set([
  'si',
  'yes',
  'confirmo',
  'confirmar',
  'confirmado',
  'ok',
  'dale',
  'listo',
]);
const NO_TOKENS = new Set(['no', 'cancela', 'cancelar', 'cancelo', 'cancelado']);

/**
 * Keyword-match a message for a confirm/decline intent → 'yes' | 'no' | null
 * (unclear). Conservative: if BOTH or NEITHER class of token appears it returns
 * null, so an ambiguous reply never auto-changes a booking.
 */
export function parseYesNo(text: string | null | undefined): 'yes' | 'no' | null {
  if (!text) return null;
  const tokens = norm(text).split(/\s+/).filter(Boolean);
  let yes = false;
  let no = false;
  for (const t of tokens) {
    if (YES_TOKENS.has(t)) yes = true;
    if (NO_TOKENS.has(t)) no = true;
  }
  if (yes && !no) return 'yes';
  if (no && !yes) return 'no';
  return null;
}

// Phrases that decline or move the visit; matched on `norm`ed text (accent-insensitive).
const NEGATION_PHRASES = [
  'no puedo',
  'no voy',
  'no podre',
  'no voy a poder',
  'cancelar',
  'cancelo',
  'cambiar la fecha',
];

/**
 * Spec 139: `parseYesNo` as a classified verdict (the keyword path, no model).
 * - A yes with no negation token is decisive (1), as on master ("Sí, confirmo mi cita").
 * - A no is decisive (1) when it carries a clear negation phrase ("no puedo", "cancelar") or is
 *   at most two words ("no", "no gracias"); a bare "no" inside a longer sentence ("no sé a qué
 *   hora es") is ambiguous (0.5) and so is acted on as unclear.
 * - A clear phrase with no yes token ("cambiar la fecha") is a negation even without a `no`.
 */
export function keywordVerdict(
  text: string | null | undefined,
): Classified<'yes' | 'negation' | 'unclear'> {
  const r = parseYesNo(text);
  const n = norm(text ?? '')
    .split(/\s+/)
    .filter(Boolean);
  const padded = ` ${n.join(' ')} `;
  const phrase = NEGATION_PHRASES.some((p) => padded.includes(` ${p} `));
  if (r === 'yes') return { verdict: 'yes', confidence: 1, via: 'keyword' };
  if (r === 'no')
    return { verdict: 'negation', confidence: phrase || n.length <= 2 ? 1 : 0.5, via: 'keyword' };
  if (phrase && !n.some((t) => YES_TOKENS.has(t)))
    return { verdict: 'negation', confidence: 1, via: 'keyword' };
  return { verdict: 'unclear', confidence: 0, via: 'keyword' };
}

/**
 * Did this reminder ask the client for an answer? The confirmation stage always counts; the
 * 24h/2h templates ask "¿Confirmas tu asistencia?", and the SÍ/NO call-to-action counts too.
 */
export function reminderAsksForAnswer(stage: string, text: string | null | undefined): boolean {
  return stage === 'confirmation' || norm(text ?? '').includes('confirm'); // confirmas / confirm / confirmar
}
