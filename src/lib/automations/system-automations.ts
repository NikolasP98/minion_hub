/**
 * Manifest of the hub's SYSTEM automations — the cron-driven endpoints that run
 * on a schedule with no agent and no chat behind them.
 *
 * ⚠️ Scheduling lives OUTSIDE this repo. The hub cannot read netcup's crontab,
 * so `wiring` is a hand-verified field, not live state. Re-verify with:
 *
 *     ssh niko@152.53.91.108 'crontab -l'        # + vercel.json "crons"
 *
 * Keep it honest: an entry claiming `netcup` that isn't in that output is worse
 * than no manifest at all. This surface exists precisely BECAUSE that drift is
 * invisible otherwise — `/api/crm/dni-validation/tick` was built, allowlisted in
 * hooks.server.ts, and then never scheduled, so it silently never ran. The
 * 2026-09-13 audit found the reverse drift too: nine ticks listed here as
 * `netcup` had been dropped from the crontab on 2026-07-25 and never restored.
 *
 * netcup ticks run through `~/.config/minion/health-gated-tick` (a Supabase
 * Auth health probe, then the endpoint) against the loopback Node worker; the
 * attachments case targets Vercel because that worker build predates the route.
 *
 * Adding a tick? It needs THREE things or it does nothing: the route, an entry
 * in the hooks.server.ts unauthenticated-API allowlist, and a crontab line.
 */
export type AutomationWiring = 'netcup' | 'vercel' | 'paused' | 'unscheduled';
/** Keys of the `automation_cadence_*` messages. */
export type Cadence =
  | 'five_minutes'
  | 'minute'
  | 'ten_minutes'
  | 'quarter_hourly'
  | 'half_hourly'
  | 'hourly'
  | 'daily'
  | 'daily_3am'
  | 'weekly'
  | 'semimonthly';

export interface SystemAutomation {
  /** Endpoint path (with its scheduled query string) — also the stable id. */
  path: string;
  /** Message key suffix in `messages/*.json`: `automation_<key>_{title,desc}`. */
  key: string;
  /** Human cadence as scheduled (or as intended, when unscheduled). */
  cadence: Cadence;
  wiring: AutomationWiring;
}

// TODO(handoff): `/api/pos/shifts/auto-close` (vercel.json, hourly, spec 148) is missing from this list; adding
// it needs `automation_pos_shift_auto_close_{title,desc}` messages (es, en). meta proposals/2026-10-10-hub-inbox-notifications-reminders.md.
/** Verified against `crontab -l` on 152.53.91.108 + vercel.json on 2026-09-13. */
export const SYSTEM_AUTOMATIONS: SystemAutomation[] = [
  // ── Scheduled on netcup — cadence verified against `crontab -l` ──────────
  { path: '/api/meta/sync/tick', key: 'meta_sync', cadence: 'ten_minutes', wiring: 'netcup' },
  // Owner OK 2026-11-25: `health-gated-tick reminders` at 1-59/5 on the global lock. Paused the same day (commented
  // out in the crontab): FACES WhatsApp was not linked, and a failed send is never retried.
  // TODO(handoff): un-comment the crontab line and flip to 'netcup' once the number is linked and failed sends retry
  // (proposals/2026-11-25-reminders-failed-send-retry.md).
  {
    path: '/api/scheduling/reminders/tick',
    key: 'reminders',
    cadence: 'five_minutes',
    wiring: 'paused',
  },
  // SUSII is decommissioned; this is a no-op safety net, so hourly is plenty.
  { path: '/api/finances/sync/tick', key: 'finance_sync', cadence: 'hourly', wiring: 'netcup' },
  {
    path: '/api/attachments/sweep/tick?mode=deletion-claims',
    key: 'attachment_sweep_claims',
    cadence: 'hourly',
    wiring: 'netcup',
  },
  // Default mode, daily 03:37: never-linked uploads older than 24 h plus files
  // whose every link has sat in the trash for 30+ days (the recycle-bin purge).
  // Scheduled 2026-09-13 after a read-only preflight found 0 reapable files.
  {
    path: '/api/attachments/sweep/tick',
    key: 'attachment_sweep',
    cadence: 'daily',
    wiring: 'netcup',
  },

  // Resumed 2026-09-12 evening: adopted onto the fenced Node worker
  // (scripts/ops/hub-worker-release.md). Runs via `health-gated-tick jobs`.
  // Since 2026-10-11 also runs the inbox evaluator (appointment.overdue,
  // visit.unpaid, shift.open_after_hours; Slice 4 added stock.low,
  // service.paid_unscheduled, package.expiring, plan.overdue,
  // finance.sync_failed, crm.dni_pending, crm.birthday) — same route, no
  // new crontab line. Since spec 041 S4 also sends door follow-ups (one
  // WhatsApp per form-door lead after the door's delay) — same route, no new
  // crontab line. Cadence re-verified on the box 2026-10-25: `15-59/30 * * * *`
  // (every 30 min since the 2026-10-12 netcup change), so a follow-up can go
  // out up to 30 min after its delay.
  { path: '/api/jobs/tick', key: 'jobs', cadence: 'half_hourly', wiring: 'netcup' },

  // Box-local controller, not a hub API route — no path/allowlist entry
  // applies. Lives at ~/.config/minion/brain-vector-health-controller on
  // the netcup box; see scripts/ops/ for related worker/runbook docs.
  {
    path: '(box-local) brain-vector-health-controller',
    key: 'brain_vector_health',
    cadence: 'five_minutes',
    wiring: 'netcup',
  },

  // ── Scheduled by Vercel (vercel.json crons) ──────────────────────────────
  {
    path: '/api/marketplace/sync/tick',
    key: 'marketplace_sync',
    cadence: 'half_hourly',
    wiring: 'vercel',
  },
  {
    path: '/api/finances/sync/daily',
    key: 'finance_daily',
    cadence: 'daily_3am',
    wiring: 'vercel',
  },
  {
    path: '/api/crm/insights/word-frequency/refresh',
    key: 'word_frequency',
    cadence: 'daily',
    wiring: 'vercel',
  },
  {
    path: '/api/crm/insights/word-frequency/refresh/full',
    key: 'word_frequency_full',
    cadence: 'weekly',
    wiring: 'vercel',
  },

  // ── On netcup, line commented out ─────────────────────────────────────────
  // Added to the crontab 2026-11-25 01:30 (spec 139 first launch) and commented out the same day:
  // the chosen WhatsApp number (FACES OFICIAL, ending 526) was never paired, so every send failed.
  // Resume per spec 139 §6: choose a linked number on Recordatorios with reminders off, then
  // uncomment the line and turn reminders on. Late stages are skipped, not sent, after the pause.
  {
    path: '/api/scheduling/reminders/tick',
    key: 'reminders',
    cadence: 'minute',
    wiring: 'paused',
  },

  // ── Built + allowlisted, NOT in `crontab -l` ─────────────────────────────
  // Dropped from the crontab on 2026-07-25 (Supabase pool-drain recovery lane)
  // and never restored. Their modules have no production usage yet; restore each
  // as a `health-gated-tick` case when it does, then flip it to `netcup`.
  // Removed from vercel.json crons 2026-10-12 (hub perf/debloat-a): the
  // corpus jobs it enqueued are no longer consumed since the `/api/jobs/tick`
  // cron was removed in hub #486. Route file kept in place.
  {
    path: '/api/brains/reconcile/tick',
    key: 'brains_reconcile',
    cadence: 'daily',
    wiring: 'unscheduled',
  },
  {
    path: '/api/notifications/tick',
    key: 'notifications',
    cadence: 'minute',
    wiring: 'unscheduled',
  },
  { path: '/api/org-config/tick', key: 'org_config', cadence: 'hourly', wiring: 'unscheduled' },
  {
    path: '/api/reliability/retention/tick',
    key: 'retention',
    cadence: 'semimonthly',
    wiring: 'unscheduled',
  },
  { path: '/api/memberships/tick', key: 'memberships', cadence: 'hourly', wiring: 'unscheduled' },
  { path: '/api/crm/dni-validation/tick', key: 'dni', cadence: 'hourly', wiring: 'unscheduled' },
  {
    path: '/api/email-ledger/tick',
    key: 'email_ledger',
    cadence: 'daily_3am',
    wiring: 'unscheduled',
  },
  {
    path: '/api/crm/conversations/vectorize/tick',
    key: 'vectorize',
    cadence: 'hourly',
    wiring: 'unscheduled',
  },
  {
    path: '/api/crm/conversations/analyze/tick',
    key: 'analyze',
    cadence: 'hourly',
    wiring: 'unscheduled',
  },
  // The relationship-inference kernel: route + allowlist entry exist, no
  // crontab line ever did. ⚠️ It throws on the local worker until the
  // BRAIN_VECTOR_* keys are set there.
  {
    path: '/api/crm/relationship/tick',
    key: 'crm_relationship',
    cadence: 'hourly',
    wiring: 'unscheduled',
  },
];

/** Live first, then paused, then unscheduled — the gaps are what need attention. */
export function sortedSystemAutomations(): SystemAutomation[] {
  const rank: Record<AutomationWiring, number> = {
    netcup: 0,
    vercel: 1,
    paused: 2,
    unscheduled: 3,
  };
  return [...SYSTEM_AUTOMATIONS].sort(
    (a, b) => rank[a.wiring] - rank[b.wiring] || a.path.localeCompare(b.path),
  );
}

/** Anything that is not actually running on a schedule. */
export const unscheduledCount = () =>
  SYSTEM_AUTOMATIONS.filter((a) => a.wiring === 'unscheduled' || a.wiring === 'paused').length;
