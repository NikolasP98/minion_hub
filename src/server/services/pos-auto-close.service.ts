import { and, eq, gte, lt } from 'drizzle-orm';
import { getCoreDb } from '$server/db/pg-client';
import { withOrgCore } from '$server/db/with-org-core';
import { posSettings, posShifts } from '$server/db/pg-pos-schema';
import type { CoreCtx } from '$server/auth/core-ctx';
import { instantDateKey, startOfZonedDate } from '$lib/time/zoned';
import { getFinSettings } from './finance.service';
import { closeShift, emitShiftTickets } from './pos.service';

/** Orgs running "Caja automática" (spec 148). Cross-org read, like every cron tick. */
export async function listAutoShiftOrgs(): Promise<string[]> {
  const rows = await getCoreDb()
    .select({ orgId: posSettings.orgId })
    .from(posSettings)
    .where(eq(posSettings.shiftMode, 'auto'));
  return rows.map((r) => r.orgId);
}

/**
 * Close every shift of one automatic org that opened before today's local
 * midnight, through the normal `closeShift` (so the day's tickets go to SUNAT
 * exactly as on a manual close), with counted = expected. A shift opened after
 * midnight is today's and stays open; a re-run finds nothing left to close.
 *
 * Runs hourly, so a missed or failed close is retried within the hour. The first
 * sale after midnight closes yesterday's shift itself (`lockedOpenShiftInTx`), so a
 * sale never lands in the wrong day.
 *
 * Then it keeps SUNAT consistent (spec 148 S2): every shift closed in the last
 * 7 days gets its unsent live tickets sent again — the ones a sale closed without
 * emitting, and those a transient fault (network, server, timeout) left as error.
 * SUNAT validation rejections (`soap-env:Client…`) are NOT resent: they would fail
 * the same way; nor is a ticket after 3 errors (each try burns a correlativo). Those
 * wait for "Reintentar" and show in the "Pendiente SUNAT" inbox item.
 */
export async function autoCloseOrgShifts(
  ctx: CoreCtx,
  now: Date,
): Promise<{ closed: number; failed: number; resent: number }> {
  const tz = (await getFinSettings(ctx)).timezone;
  const midnight = startOfZonedDate(instantDateKey(now, tz), tz);
  if (!midnight.ok) throw new Error(`cannot resolve local midnight in ${tz}`);
  const stale = await withOrgCore(ctx, (tx) =>
    tx
      .select({ id: posShifts.id, openedBy: posShifts.openedBy })
      .from(posShifts)
      .where(
        and(
          eq(posShifts.orgId, ctx.tenantId),
          eq(posShifts.status, 'open'),
          lt(posShifts.openedAt, midnight.instant),
        ),
      ),
  );
  let closed = 0;
  let failed = 0;
  // closeShift already sent these shifts' tickets: the resend below skips them.
  const closedNow = new Set<string>();
  for (const shift of stale) {
    try {
      await closeShift(ctx, {
        counted: {},
        countedFromExpected: true,
        note: 'Cierre automático',
        // closed_by is a profile uuid; the job acts for the cashier who opened it.
        actor: { id: shift.openedBy, name: 'cierre-automatico' },
        shiftId: shift.id,
      });
      closed++;
      closedNow.add(shift.id);
    } catch (e) {
      failed++;
      console.error('[pos] auto-close failed for shift', shift.id, e);
    }
  }
  let resent = 0;
  const recent = await withOrgCore(ctx, (tx) =>
    tx
      .select({ id: posShifts.id })
      .from(posShifts)
      .where(
        and(
          eq(posShifts.orgId, ctx.tenantId),
          eq(posShifts.status, 'closed'),
          gte(posShifts.closedAt, new Date(now.getTime() - RESEND_WINDOW_MS)),
        ),
      ),
  );
  for (const shift of recent) {
    if (closedNow.has(shift.id)) continue;
    try {
      resent += (await emitShiftTickets(ctx, shift.id, { automatic: true })).queued;
    } catch (e) {
      failed++;
      console.error('[pos] SUNAT resend failed for shift', shift.id, e);
    }
  }
  return { closed, failed, resent };
}

const RESEND_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
