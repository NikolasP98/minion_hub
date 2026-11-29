import { and, eq, gt, isNull, lt, ne, sql } from 'drizzle-orm';
import { withOrgCore } from '$server/db/with-org-core';
import { posShifts, posTickets } from '$server/db/pg-pos-schema';
import { appNotifications } from '$server/db/pg-inbox-schema';
import { emissionAllowedByMethods, getPosSettingsInTx } from '$server/services/pos/settings';
import { periodLockExists } from '$server/services/pos/period-locks';
import type { CoreCtx } from '$server/auth/core-ctx';
import type { Rule, RuleResult } from './types';

/** Grace after a shift closes: the close itself (or the hourly resend) is still sending. */
const GRACE_MS = 60 * 60 * 1000;

export interface PendingTicket {
  lastStatus: string | null;
  lastMessage: string | null;
  methods: string[] | null;
}

/** Pure: of the closed-shift tickets SUNAT has not accepted, keep the declarable
 *  ones and split them into rejected (last row error/rejected) and not yet sent.
 *  Exported for the unit test. */
export function summarizeSunatPending(
  rows: readonly PendingTicket[],
  methods: Parameters<typeof emissionAllowedByMethods>[0],
): { rejected: number; pending: number; lastMessage: string | null } {
  let rejected = 0;
  let pending = 0;
  let lastMessage: string | null = null;
  for (const row of rows) {
    if (
      !emissionAllowedByMethods(
        methods,
        (row.methods ?? []).map((method) => ({ method })),
      )
    )
      continue;
    if (row.lastStatus === 'error' || row.lastStatus === 'rejected') {
      rejected++;
      lastMessage ??= row.lastMessage;
    } else pending++;
  }
  return { rejected, pending, lastMessage };
}

// shortcut: see appointment-overdue.ts — fixed Spanish strings, no per-viewer locale.
function body(s: ReturnType<typeof summarizeSunatPending>): string {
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
  async evaluate(ctx: CoreCtx, now: Date): Promise<RuleResult> {
    return withOrgCore(ctx, async (tx) => {
      const settings = await getPosSettingsInTx(tx, ctx.tenantId);
      const org = ctx.tenantId;
      const rows =
        settings.emission.mode !== 'shadow'
          ? []
          : await tx
              .select({
                lastStatus: sql<
                  string | null
                >`(select e.status from pos_emissions e where e.org_id = ${org} and e.ticket_id = ${posTickets.id} order by e.created_at desc limit 1)`,
                lastMessage: sql<
                  string | null
                >`(select e.response_description from pos_emissions e where e.org_id = ${org} and e.ticket_id = ${posTickets.id} order by e.created_at desc limit 1)`,
                methods: sql<
                  string[] | null
                >`(select array_agg(p.method) from pos_payments p where p.org_id = ${org} and p.ticket_id = ${posTickets.id})`,
              })
              .from(posTickets)
              .innerJoin(posShifts, eq(posShifts.id, posTickets.shiftId))
              .where(
                and(
                  eq(posTickets.orgId, org),
                  ne(posTickets.status, 'void'),
                  gt(posTickets.total, '0'),
                  eq(posShifts.status, 'closed'),
                  lt(posShifts.closedAt, new Date(now.getTime() - GRACE_MS)),
                  sql`not exists (select 1 from pos_emissions e where e.org_id = ${org} and e.ticket_id = ${posTickets.id} and e.status = 'accepted')`,
                  // A locked month is archived: nothing there can still be sent (T4).
                  sql`not ${periodLockExists(org, posTickets.submittedAt)}`,
                ),
              );
      const summary = summarizeSunatPending(rows, settings.methods);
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
              body: body(summary),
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
