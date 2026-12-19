/** The four event kinds every organization starts with (`sched_event_kinds`, position = index).
 *  Written once by `bootstrapOrganization`; the one-time fill for older orgs,
 *  `supabase/migrations/20261204120000_sched_event_kinds_default_fill.sql`, and its unique-version
 *  replay, `20261210130000_sched_event_kinds_refill.sql`, repeat these values. */
export const DEFAULT_EVENT_KINDS: ReadonlyArray<{
  name: string;
  color: string;
  isDefault: boolean;
}> = [
  { name: 'Appointment', color: '#3b82f6', isDefault: true },
  { name: 'Block', color: '#6b7280', isDefault: false },
  { name: 'Meeting', color: '#a855f7', isDefault: false },
  { name: 'Internal', color: '#f59e0b', isDefault: false },
];
