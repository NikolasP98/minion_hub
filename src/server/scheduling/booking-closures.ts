import { and, asc, eq, gt, lt } from 'drizzle-orm';
import { schedClosures } from '$server/db/pg-scheduling-schema';
import type { CoreTx } from '$server/db/with-org-core';
import { overlappingClosures } from '$lib/time/closures';
import type { TimeWindow } from './slots';

export async function loadAgendaClosures(tx: CoreTx, orgId: string, from: Date, to: Date) {
  return tx
    .select({
      id: schedClosures.id,
      start: schedClosures.startsAt,
      end: schedClosures.endsAt,
      reason: schedClosures.reason,
    })
    .from(schedClosures)
    .where(
      and(
        eq(schedClosures.orgId, orgId),
        lt(schedClosures.startsAt, to),
        gt(schedClosures.endsAt, from),
      ),
    )
    .orderBy(asc(schedClosures.startsAt), asc(schedClosures.id));
}

export type AgendaClosure = Awaited<ReturnType<typeof loadAgendaClosures>>[number];

export class BookingClosedError extends Error {
  readonly code = 'agenda_closed';

  constructor(readonly closures: AgendaClosure[]) {
    super('The agenda is closed at that time. Please choose another time.');
    this.name = 'BookingClosedError';
  }
}

/** Only authenticated staff booking handlers supply acknowledgements. Each ID
 * corresponds to a closure in the warning, so a newly added closure asks again. */
export interface ClosureConfirmation {
  confirmedClosureIds?: readonly string[];
}

export async function checkAgendaPlacement(
  tx: CoreTx,
  orgId: string,
  windows: readonly TimeWindow[],
  confirmation: ClosureConfirmation = {},
) {
  if (!windows.length) return;
  const from = new Date(Math.min(...windows.map(({ start }) => start.getTime())));
  const to = new Date(Math.max(...windows.map(({ end }) => end.getTime())));
  const closures = await loadAgendaClosures(tx, orgId, from, to);
  const hits = new Map<string, AgendaClosure>();
  for (const { start, end } of windows) {
    for (const closure of overlappingClosures(closures, start.getTime(), end.getTime())) {
      hits.set(closure.id, closure);
    }
  }
  if ([...hits.keys()].some((id) => !confirmation.confirmedClosureIds?.includes(id)))
    throw new BookingClosedError([...hits.values()]);
}

export function timeChanged(previous: { startTime: Date; endTime: Date }, next: TimeWindow) {
  return +previous.startTime !== +next.start || +previous.endTime !== +next.end;
}
