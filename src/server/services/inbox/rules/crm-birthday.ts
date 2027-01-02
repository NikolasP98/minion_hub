import { and, eq, isNull, or, sql } from 'drizzle-orm';
import { withOrgCore } from '$server/db/with-org-core';
import { parties } from '$server/db/pg-party-schema';
import { appNotifications } from '$server/db/pg-inbox-schema';
import { resolveOrgTimezone, orgLocalDateString } from '$server/services/inbox/daily-feed.service';
import type { CoreCtx } from '$server/auth/core-ctx';
import type { RuleResult } from './types';

/** Pure boundary check: `dob`'s month-day matches `today`'s (both
 *  'YYYY-MM-DD') — the year is irrelevant, only the anniversary matters.
 *  Exported for the unit test.
 *
 *  shortcut: a Feb-29 `dob` never matches in a non-leap year (string
 *  comparison, no Feb-28/Mar-1 fallback) — upgrade only if a real contact
 *  with that birth date reports missing their notification. */
export function isBirthdayToday(dob: string | null, today: string): boolean {
  if (!dob) return false;
  return dob.slice(5) === today.slice(5);
}

// shortcut: see appointment-overdue.ts — fixed Spanish strings, no per-viewer locale.
function title(): string {
  return 'Cumpleaños hoy';
}
/** A count, never names: a reader limited to their own clients must learn no other name here. */
function body(count: number): string | null {
  if (count === 0) return null;
  return count === 1 ? '1 cliente cumple años hoy' : `${count} clientes cumplen años hoy`;
}

/** The notice is about clients, so only roles that may view client records receive it. */
const RECIPIENTS = { scope: 'role', capability: 'crm:view' } as const;

export const crmBirthdayRule = {
  key: 'crm.birthday',
  async evaluate(ctx: CoreCtx, now: Date, repairOnly = false): Promise<RuleResult> {
    const tz = await resolveOrgTimezone(ctx);
    const today = orgLocalDateString(tz, now);

    return withOrgCore(ctx, async (tx) => {
      const candidates = await tx
        .select({ id: parties.id, dob: parties.dob })
        .from(parties)
        .where(and(eq(parties.orgId, ctx.tenantId), sql`${parties.dob} is not null`));

      const birthdays = candidates.filter((p) => isBirthdayToday(p.dob, today));
      const dedupeKey = `crm-birthday:${ctx.tenantId}:${today}`;
      const upserts: RuleResult['upserts'] =
        repairOnly || birthdays.length === 0
          ? []
          : [
              {
                ...RECIPIENTS,
                orgId: ctx.tenantId,
                kind: 'crm.birthday',
                severity: 'info',
                title: title(),
                body: body(birthdays.length),
                // The client list this links to shows each reader only the clients they may see.
                href: '/crm/customers',
                data: { count: birthdays.length },
                subjectType: 'org_day',
                subjectId: today,
                dedupeKey,
              },
            ];

      // Notices written in the earlier form went to the whole organization and held names, and
      // today's is never rewritten (insert-or-skip on the dedupe key): rewrite them here, each
      // with the count of clients whose birthday is the notice's day. Rows without a stored
      // count or with organization scope are rewritten.
      // TODO(handoff): Remove the repair after rollout and postflight (Hub #1824).
      const earlier = await tx
        .select({ id: appNotifications.id, subjectId: appNotifications.subjectId })
        .from(appNotifications)
        .where(
          and(
            eq(appNotifications.kind, 'crm.birthday'),
            eq(appNotifications.orgId, ctx.tenantId),
            or(eq(appNotifications.scope, 'org'), sql`${appNotifications.data}->>'count' is null`),
          ),
        );
      for (const row of earlier) {
        const count = candidates.filter((p) => isBirthdayToday(p.dob, row.subjectId ?? '')).length;
        await tx
          .update(appNotifications)
          .set({ ...RECIPIENTS, body: body(count), data: { count } })
          .where(eq(appNotifications.id, row.id));
      }

      if (repairOnly) return { upserts, resolve: [] };

      // Resolve: yesterday's (or earlier) birthday row — the dedupe key
      // carries the date, so a previous day's row is never re-matched by
      // today's upsert; it resolves once the date it names is no longer today.
      const existing = await tx
        .select({ dedupeKey: appNotifications.dedupeKey, subjectId: appNotifications.subjectId })
        .from(appNotifications)
        .where(
          and(
            eq(appNotifications.kind, 'crm.birthday'),
            eq(appNotifications.orgId, ctx.tenantId),
            isNull(appNotifications.resolvedAt),
          ),
        );
      const resolve = existing
        .filter((r) => r.subjectId !== today)
        .map((r) => r.dedupeKey)
        .filter((k): k is string => Boolean(k));
      return { upserts, resolve };
    });
  },
};
