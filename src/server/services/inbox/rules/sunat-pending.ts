import { and, eq, isNull, sql } from 'drizzle-orm';
import { withOrgCore } from '$server/db/with-org-core';
import { posTickets } from '$server/db/pg-pos-schema';
import { appNotifications } from '$server/db/pg-inbox-schema';
import { getPosSettingsInTx, paidWithUndeclaredSql } from '$server/services/pos/settings';
import { periodLockExists } from '$server/services/pos/period-locks';
import type { CoreCtx } from '$server/auth/core-ctx';
import type { Rule, RuleResult } from './types';

/** Grace after a shift closes: the close itself (or the hourly resend) is still sending. */
const GRACE_MS = 60 * 60 * 1000;
/** Same window as the hourly resend (pos-auto-close.service): older shifts are history. */
const WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export interface SunatPendingSummary {
  rejected: number;
  pending: number;
  lastMessage: string | null;
}

// shortcut: see appointment-overdue.ts — fixed Spanish strings, no per-viewer locale.
export function pendingBody(s: SunatPendingSummary): string {
  const parts: string[] = [];
  if (s.rejected)
    parts.push(
      `${s.rejected} rechazados por SUNAT` +
        (s.lastMessage ? ` (último: ${s.lastMessage.slice(0, 140)})` : ''),
    );
  if (s.pending) parts.push(`${s.pending} por enviar`);
  return parts.join(' · ');
}

/**
 * "Pendiente SUNAT" (spec 148 S2): every declarable sale of a closed shift should
 * have SUNAT's acceptance on file within the hour. One org-level item for POS
 * managers with the counts; zero = consistent with SUNAT, and the item resolves.
 */
export const sunatPendingRule: Rule = {
  key: 'pos.sunat_pending',
  toggleId: 'pos',
  async evaluate(ctx: CoreCtx, now: Date): Promise<RuleResult> {
    return withOrgCore(ctx, async (tx) => {
      const settings = await getPosSettingsInTx(tx, ctx.tenantId);
      const org = ctx.tenantId;
      const ticketId = sql`${posTickets.id}`;
      // Counted in SQL: declarable (non-zero, no undeclared tender, month not locked)
      // live tickets of shifts closed 1 h – 7 d ago with no accepted emission, split by
      // their latest emission row.
      const [row] =
        settings.emission.mode !== 'shadow'
          ? []
          : ((await tx.execute(sql`
              select
                count(*) filter (where last.status in ('error', 'rejected'))::int as rejected,
                count(*) filter (where last.status is null or last.status not in ('error', 'rejected'))::int as pending,
                (array_agg(last.msg order by last.created_at desc)
                  filter (where last.status in ('error', 'rejected')))[1] as "lastMessage"
              from pos_tickets
              join pos_shifts s on s.id = pos_tickets.shift_id
              left join lateral (
                select e.status, e.response_description as msg, e.created_at
                from pos_emissions e
                where e.org_id = ${org} and e.ticket_id = pos_tickets.id
                order by e.created_at desc limit 1
              ) last on true
              where pos_tickets.org_id = ${org}
                and pos_tickets.status <> 'void'
                and pos_tickets.total > 0
                and s.status = 'closed'
                and s.closed_at >= ${new Date(now.getTime() - WINDOW_MS)}
                and s.closed_at < ${new Date(now.getTime() - GRACE_MS)}
                and not exists (select 1 from pos_emissions e
                  where e.org_id = ${org} and e.ticket_id = pos_tickets.id and e.status = 'accepted')
                and not ${paidWithUndeclaredSql(org, ticketId, settings.methods)}
                and not ${periodLockExists(org, posTickets.submittedAt)}
            `)) as unknown as SunatPendingSummary[]);
      const summary: SunatPendingSummary = {
        rejected: Number(row?.rejected ?? 0),
        pending: Number(row?.pending ?? 0),
        lastMessage: row?.lastMessage ?? null,
      };
      const dirty = summary.rejected + summary.pending > 0;
      // Day + counts in the key: a changed count is a new row and the old one resolves
      // (a resolved key never re-fires, so the day keeps a returning count visible).
      const day = now.toISOString().slice(0, 10);
      const dedupeKey = `sunat-pending:${org}:${day}:${summary.rejected}:${summary.pending}`;
      const upserts: RuleResult['upserts'] = dirty
        ? [
            {
              scope: 'role',
              orgId: org,
              capability: 'pos:manage',
              kind: 'pos.sunat_pending',
              severity: summary.rejected ? 'critical' : 'warning',
              title: 'Pendiente SUNAT',
              body: pendingBody(summary),
              href: '/pos/history',
              subjectType: 'pos_settings',
              subjectId: org,
              dedupeKey,
            },
          ]
        : [];
      const existing = await tx
        .select({ dedupeKey: appNotifications.dedupeKey })
        .from(appNotifications)
        .where(
          and(
            eq(appNotifications.kind, 'pos.sunat_pending'),
            eq(appNotifications.orgId, org),
            isNull(appNotifications.resolvedAt),
          ),
        );
      const resolve = existing
        .map((r) => r.dedupeKey)
        .filter((k): k is string => Boolean(k) && (!dirty || k !== dedupeKey));
      return { upserts, resolve };
    });
  },
};
