import { describe, it, expect } from 'vitest';
import {
  dueStages,
  planStages,
  lateGraceMinutes,
  maxLeadMinutes,
  expandRoles,
  resolveRecipient,
  parseYesNo,
  keywordVerdict,
  reminderAsksForAnswer,
} from './reminders';
import type { ReminderStage } from '$server/db/pg-reminders-schema';

const STAGES: ReminderStage[] = [
  { key: 'confirmation' },
  { key: '24h', minutesBefore: 1440 },
  { key: '2h', minutesBefore: 120 },
];
const iso = (s: string) => new Date(s);
const keys = (st: ReminderStage[]) => st.map((s) => s.key).sort();

// Appointment at 2026-06-20 15:00Z, created 2026-06-10.
const booking = (over: Partial<{ start: string; created: string; status: string }> = {}) => ({
  startTime: iso(over.start ?? '2026-06-20T15:00:00Z'),
  createdAt: iso(over.created ?? '2026-06-10T00:00:00Z'),
  status: over.status ?? 'accepted',
});

describe('dueStages', () => {
  it('fires confirmation as soon as the booking exists (far from appointment)', () => {
    const due = dueStages({
      booking: booking(),
      stages: STAGES,
      now: iso('2026-06-10T00:01:00Z'),
      sentStageKeys: [],
    });
    expect(keys(due)).toEqual(['confirmation']);
  });

  it('opens the 24h window exactly 1440 min before start', () => {
    // 24h before 15:00 on Jun20 = 15:00 on Jun19.
    const before = dueStages({
      booking: booking(),
      stages: STAGES,
      now: iso('2026-06-19T14:59:00Z'),
      sentStageKeys: ['confirmation'],
    });
    expect(keys(before)).toEqual([]);
    const at = dueStages({
      booking: booking(),
      stages: STAGES,
      now: iso('2026-06-19T15:00:00Z'),
      sentStageKeys: ['confirmation'],
    });
    expect(keys(at)).toEqual(['24h']);
  });

  it('opens the 2h window 120 min before start', () => {
    const at = dueStages({
      booking: booking(),
      stages: STAGES,
      now: iso('2026-06-20T13:00:00Z'),
      sentStageKeys: ['confirmation', '24h'],
    });
    expect(keys(at)).toEqual(['2h']);
  });

  it('never re-sends an already-recorded stage', () => {
    const due = dueStages({
      booking: booking(),
      stages: STAGES,
      now: iso('2026-06-20T13:30:00Z'),
      sentStageKeys: ['confirmation', '24h', '2h'],
    });
    expect(due).toHaveLength(0);
  });

  it('skips everything once the appointment has started/passed', () => {
    const due = dueStages({
      booking: booking(),
      stages: STAGES,
      now: iso('2026-06-20T15:00:00Z'),
      sentStageKeys: [],
    });
    expect(due).toHaveLength(0);
  });

  it('skips reminders for non-active bookings (cancelled/completed/no_show)', () => {
    for (const status of ['cancelled', 'completed', 'no_show', 'rejected']) {
      const due = dueStages({
        booking: booking({ status }),
        stages: STAGES,
        now: iso('2026-06-19T16:00:00Z'),
        sentStageKeys: [],
      });
      expect(due).toHaveLength(0);
    }
  });

  it('self-corrects on reschedule: a later startTime reopens future windows', () => {
    // Originally 24h already sent; rescheduled far out — 24h stays sent (dedup),
    // but if it had NOT been sent, the new window governs.
    const due = dueStages({
      booking: booking({ start: '2026-07-01T15:00:00Z' }),
      stages: STAGES,
      now: iso('2026-06-19T15:00:00Z'),
      sentStageKeys: ['confirmation'],
    });
    // 24h before Jul 1 hasn't opened yet on Jun 19 → nothing due.
    expect(due).toHaveLength(0);
  });

  it('a booking made inside the 2h window gets the confirmation and the 2h, not a late 24h', () => {
    // Created 100 min before start: the 24h window opened 22 h ago (late); the 2h one 20 min ago (on time).
    const plan = planStages({
      booking: booking({ created: '2026-06-20T13:20:00Z' }),
      stages: STAGES,
      now: iso('2026-06-20T13:20:00Z'),
      sentStageKeys: [],
    });
    expect(keys(plan.send)).toEqual(['2h', 'confirmation']);
    expect(keys(plan.late)).toEqual(['24h']);
  });

  it('maxLeadMinutes returns the widest time-based window', () => {
    expect(maxLeadMinutes(STAGES)).toBe(1440);
    expect(maxLeadMinutes([{ key: 'confirmation' }])).toBe(0);
  });
});

// Spec 139 §6: after a pause, nothing late is sent; late stages are reported so the caller records them.
describe('planStages: late stages are skipped', () => {
  const LIMA_TODAY_16 = '2026-12-05T21:00:00Z'; // Sat 5 Dec 16:00 in Lima (UTC-5)
  const LIMA_TODAY_09 = '2026-12-05T14:00:00Z'; // Sat 5 Dec 09:00 in Lima

  it('grace is a quarter of the lead time, 10 min to 4 h', () => {
    expect(lateGraceMinutes(1440)).toBe(240); // 24h: sent while >= 20 h remain
    expect(lateGraceMinutes(120)).toBe(30); // 2h: sent while >= 90 min remain
    expect(lateGraceMinutes(20)).toBe(10); // floor
    expect(lateGraceMinutes(10_080)).toBe(240); // a week ahead: cap
  });

  it('booking made last week for today 16:00, first tick at 09:00 after a pause: nothing is sent', () => {
    const plan = planStages({
      booking: booking({ start: LIMA_TODAY_16, created: '2026-11-28T15:00:00Z' }),
      stages: STAGES,
      now: iso(LIMA_TODAY_09),
      sentStageKeys: [],
    });
    expect(plan.send).toEqual([]);
    expect(keys(plan.late)).toEqual(['24h', 'confirmation']);
  });

  it('the same booking still gets its 2h reminder at 14:00, on time', () => {
    const plan = planStages({
      booking: booking({ start: LIMA_TODAY_16, created: '2026-11-28T15:00:00Z' }),
      stages: STAGES,
      now: iso('2026-12-05T19:00:00Z'), // 14:00 in Lima
      sentStageKeys: ['confirmation', '24h'],
    });
    expect(keys(plan.send)).toEqual(['2h']);
    expect(plan.late).toEqual([]);
  });

  it('booking made 10 minutes ago for the day after tomorrow: the confirmation is sent', () => {
    const plan = planStages({
      booking: booking({ start: '2026-12-07T21:00:00Z', created: '2026-12-05T13:50:00Z' }),
      stages: STAGES,
      now: iso(LIMA_TODAY_09),
      sentStageKeys: [],
    });
    expect(keys(plan.send)).toEqual(['confirmation']);
    expect(plan.late).toEqual([]);
  });

  it('the 24h stage is sent while 20 h or more remain, late after', () => {
    const at = (now: string) =>
      planStages({
        booking: booking(),
        stages: STAGES,
        now: iso(now),
        sentStageKeys: ['confirmation'],
      });
    expect(keys(at('2026-06-19T19:00:00Z').send)).toEqual(['24h']); // exactly 20 h before
    expect(keys(at('2026-06-19T19:01:00Z').late)).toEqual(['24h']);
  });

  it('the 2h stage is sent while 90 min or more remain, late after', () => {
    const at = (now: string) =>
      planStages({
        booking: booking(),
        stages: STAGES,
        now: iso(now),
        sentStageKeys: ['confirmation', '24h'],
      });
    expect(keys(at('2026-06-20T13:30:00Z').send)).toEqual(['2h']);
    expect(keys(at('2026-06-20T13:31:00Z').late)).toEqual(['2h']);
  });

  it('the confirmation is on time for 6 h after the booking is made', () => {
    const at = (now: string) =>
      planStages({
        booking: booking(),
        stages: [{ key: 'confirmation' }],
        now: iso(now),
        sentStageKeys: [],
      });
    expect(keys(at('2026-06-10T06:00:00Z').send)).toEqual(['confirmation']);
    expect(keys(at('2026-06-10T06:01:00Z').late)).toEqual(['confirmation']);
  });

  it('a recorded stage is neither sent nor late; a started appointment yields nothing', () => {
    const recorded = planStages({
      booking: booking(),
      stages: STAGES,
      now: iso('2026-06-20T14:00:00Z'),
      sentStageKeys: ['confirmation', '24h', '2h'],
    });
    expect(recorded).toEqual({ send: [], late: [] });
    const started = planStages({
      booking: booking(),
      stages: STAGES,
      now: iso('2026-06-20T15:00:00Z'),
      sentStageKeys: [],
    });
    expect(started).toEqual({ send: [], late: [] });
  });

  it('dueStages is the on-time half of planStages', () => {
    const input = {
      booking: booking({ start: LIMA_TODAY_16, created: '2026-11-28T15:00:00Z' }),
      stages: STAGES,
      now: iso(LIMA_TODAY_09),
      sentStageKeys: [],
    };
    expect(dueStages(input)).toEqual(planStages(input).send);
  });
});

describe('expandRoles', () => {
  it('defaults to client, expands both', () => {
    expect(expandRoles(undefined)).toEqual(['client']);
    expect(expandRoles('client')).toEqual(['client']);
    expect(expandRoles('team')).toEqual(['team']);
    expect(expandRoles('both')).toEqual(['client', 'team']);
  });
});

describe('parseYesNo', () => {
  it('detects affirmatives (accent-insensitive)', () => {
    expect(parseYesNo('sí')).toBe('yes');
    expect(parseYesNo('Si confirmo')).toBe('yes');
    expect(parseYesNo('ok dale')).toBe('yes');
    expect(parseYesNo('YES')).toBe('yes');
  });
  it('detects negatives', () => {
    expect(parseYesNo('no')).toBe('no');
    expect(parseYesNo('No puedo, cancelar')).toBe('no');
  });
  it('returns null when ambiguous, empty, or unrelated', () => {
    expect(parseYesNo('no sé, tal vez sí')).toBeNull(); // both → unclear
    expect(parseYesNo('¿a qué hora?')).toBeNull();
    expect(parseYesNo('')).toBeNull();
    expect(parseYesNo(null)).toBeNull();
    // "no" must be a whole token, not a substring of another word.
    expect(parseYesNo('nosotros llegamos')).toBeNull();
  });
});

describe('resolveRecipient', () => {
  const c = {
    attendeePhone: '+51999',
    attendeeEmail: 'a@x.com',
    staffPhone: null,
    staffEmail: 's@x.com',
  };
  it('routes by channel identity and role', () => {
    expect(resolveRecipient('whatsapp', 'client', c)).toBe('+51999');
    expect(resolveRecipient('email', 'client', c)).toBe('a@x.com');
    expect(resolveRecipient('email', 'team', c)).toBe('s@x.com');
    // Staff has no phone → unreachable on phone channels → null (graceful skip).
    expect(resolveRecipient('whatsapp', 'team', c)).toBeNull();
  });
});

describe('keywordVerdict', () => {
  it('maps a short no to a decisive negation', () => {
    expect(keywordVerdict('no')).toEqual({ verdict: 'negation', confidence: 1, via: 'keyword' });
    expect(keywordVerdict('No, gracias')).toMatchObject({ verdict: 'negation', confidence: 1 });
  });
  it('a yes with no negation token keeps full confidence however long it is (as master)', () => {
    for (const t of ['sí confirmo', 'Sí, confirmo mi cita', 'sí, gracias, ahí estaré', 'Ok']) {
      expect(keywordVerdict(t)).toEqual({ verdict: 'yes', confidence: 1, via: 'keyword' });
    }
  });
  it('clear negation phrases are decisive, accent-insensitive', () => {
    for (const t of [
      'no puedo',
      'no voy a poder',
      'no voy a poder ir',
      'no, mejor no puedo',
      'No podré asistir mañana',
      'no podre',
      'quiero cancelar',
      'cancelo',
      'necesito cambiar la fecha',
    ]) {
      expect(keywordVerdict(t)).toMatchObject({ verdict: 'negation', confidence: 1 });
    }
  });
  it('a bare no inside a longer sentence stays ambiguous (0.5)', () => {
    expect(keywordVerdict('no sé a qué hora es')).toMatchObject({
      verdict: 'negation',
      confidence: 0.5,
    });
  });
  it('is unclear with confidence 0 when nothing or both match', () => {
    expect(keywordVerdict('hola')).toEqual({ verdict: 'unclear', confidence: 0, via: 'keyword' });
    expect(keywordVerdict('si no')).toMatchObject({ verdict: 'unclear', confidence: 0 });
    expect(keywordVerdict('👍')).toMatchObject({ verdict: 'unclear', confidence: 0 });
    expect(keywordVerdict(null)).toMatchObject({ verdict: 'unclear', confidence: 0 });
  });
});

describe('reminderAsksForAnswer', () => {
  it('counts the confirmation stage and any text that asks to confirm', () => {
    expect(reminderAsksForAnswer('confirmation', 'Tu cita quedó agendada')).toBe(true);
    expect(reminderAsksForAnswer('24h', 'Te recordamos tu cita. ¿Confirmas tu asistencia?')).toBe(
      true,
    );
    expect(reminderAsksForAnswer('2h', "Reply YES to confirm or NO if you can't make it.")).toBe(
      true,
    );
    expect(reminderAsksForAnswer('24h', 'Te esperamos mañana a las 10.')).toBe(false);
  });
});
