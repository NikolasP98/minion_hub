import { and, eq, isNotNull, isNull, lte, not, or, sql, type SQL } from 'drizzle-orm';
import { withOrgCore } from '$server/db/with-org-core';
import { schedBookings } from '$server/db/pg-scheduling-schema';
import { appNotifications } from '$server/db/pg-inbox-schema';
import type { CoreCtx } from '$server/auth/core-ctx';
import type { Rule, RuleResult } from './types';

const STALE_MS = 4 * 60 * 60 * 1000;

// shortcut: see appointment-overdue.ts — fixed Spanish strings, no per-viewer locale.
function title(): string {
  return 'Visita sin cobrar';
}
function body(when: string): string {
  return `Visita completada sin cobro · ${when}`;
}

/** SQL predicate: the visit anchored at booking `anchorId` (with `anchorMeta`)
 *  is funded — ANY member has a non-void ticket line, a live package
 *  redemption, or a non-cancelled payment plan. Members are every booking
 *  sharing the anchor's non-empty `metadata.groupId`, else the anchor alone.
 *  Every table carries an explicit `org_id` predicate on top of RLS. */
function visitFunded(orgId: string, anchorId: SQL, anchorMeta: SQL): SQL {
  return sql`exists (
    select 1 from sched_bookings m
    where m.org_id = ${orgId}
      and (m.id = ${anchorId}
        or (nullif(${anchorMeta} ->> 'groupId', '') is not null
          and m.metadata ->> 'groupId' = ${anchorMeta} ->> 'groupId'))
      and (
        exists (select 1 from pos_ticket_lines l
                join pos_tickets t on t.org_id = ${orgId} and t.id = l.ticket_id and t.status <> 'void'
                where l.org_id = ${orgId} and l.booking_id = m.id)
        or exists (select 1 from pos_package_redemptions r
                   where r.org_id = ${orgId} and r.booking_id = m.id and r.reversed_at is null)
        or exists (select 1 from pos_payment_plans p
                   where p.org_id = ${orgId} and p.booking_id = m.id and p.status <> 'cancelled')))`;
}

// TODO(handoff): proven on real SQL in visit-unpaid.pg.test.ts (PGlite) and
// against a live QA stack for appointment.overdue, but NOT yet against a
// seeded stale-completed-unpaid visit fixture — the QA seed matrix
// has no such row today. Add one (scripts/qa/seed/scheduling.ts or pos.ts) to
// close this out; see proposals/2026-10-10-hub-inbox-notifications-reminders.md.
export const visitUnpaidRule: Rule = {
  key: 'visit.unpaid',
  toggleId: 'pos',
  requires: ['scheduling'],
  async evaluate(ctx: CoreCtx, now: Date): Promise<RuleResult> {
    const orgId = ctx.tenantId;
    return withOrgCore(ctx, async (tx) => {
      // One statement per org: every stale, completed, ungrouped-or-anchor
      // visit that no member funds.
      const unpaid = await tx
        .select({ id: schedBookings.id, endTime: schedBookings.endTime })
        .from(schedBookings)
        .where(
          and(
            eq(schedBookings.orgId, orgId),
            eq(schedBookings.status, 'completed'),
            sql`coalesce(${schedBookings.metadata} ->> 'groupSeq', '0') = '0'`,
            lte(schedBookings.updatedAt, new Date(now.getTime() - STALE_MS)),
            not(visitFunded(orgId, sql`${schedBookings.id}`, sql`${schedBookings.metadata}`)),
          ),
        );

      const upserts: RuleResult['upserts'] = unpaid.map((c) => ({
        scope: 'role',
        orgId,
        capability: 'pos:manage',
        kind: 'visit.unpaid',
        severity: 'warning',
        title: title(),
        body: body(c.endTime.toISOString()),
        // TODO(handoff): see appointment-overdue.ts — same unwired deep-link param.
        href: `/scheduling/calendar?booking=${c.id}`,
        subjectType: 'sched_booking',
        subjectId: c.id,
        dedupeKey: `visit-unpaid:${orgId}:${c.id}`,
      }));

      // Resolve, in one statement: an open alert clears unless its booking is
      // still completed AND unfunded. Deliberately WITHOUT the 4 h window: an
      // unpaid visit edited recently must stay open (the dedupe index covers
      // resolved rows, so a wrongly resolved alert could never fire again),
      // and a funded one must resolve whenever it was last touched.
      const cleared = await tx
        .select({ dedupeKey: appNotifications.dedupeKey })
        .from(appNotifications)
        .where(
          and(
            eq(appNotifications.kind, 'visit.unpaid'),
            or(isNull(appNotifications.orgId), eq(appNotifications.orgId, orgId)),
            isNull(appNotifications.resolvedAt),
            isNotNull(appNotifications.dedupeKey),
            sql`not exists (
              select 1 from sched_bookings b
              where b.org_id = ${orgId}
                and b.id::text = ${appNotifications.subjectId}
                and b.status = 'completed'
                and not ${visitFunded(orgId, sql`b.id`, sql`b.metadata`)})`,
          ),
        );
      return { upserts, resolve: cleared.map((r) => r.dedupeKey as string) };
    });
  },
};
