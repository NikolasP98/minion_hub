/**
 * Everything a calendar drag can commit, on ONE function — the calendar owns
 * the dialogs that produce `MoveOpts`. Lifted verbatim from
 * `/pos/appointments/+page.svelte`'s `moveBooking`/`setStatus`, generalised
 * over `apiBase` so `/scheduling/calendar` can share it
 * (`/api/scheduling/bookings` + its `[id]/group` twin instead of
 * `/api/pos/appointments`).
 *
 *   plain / overrideConflicts → PATCH the booking (server re-runs the
 *     buffer-padded conflict check and answers 409 with the clashes)
 *   mergeWith → join that booking's visit (back-to-back, one block)
 *   detach    → leave the visit, keeping the time
 *   group     → move/resize the WHOLE visit this booking belongs to
 *   properties → a custom-column reclassification carried ON the same PATCH /
 *     group POST (HC-011): the server commits lane and time in one transaction
 *     or refuses both, answering `{ error: 'property', code }` for a refused
 *     value — toasted here naming that stage, since nothing moved.
 *
 * Status is the same split: `setStatus` PATCHes the one row, `setVisitStatus`
 * POSTs `{ status }` to `/group` so every eligible service of the event moves.
 *
 * Three of the four shapes are visit work and go to `{apiBase}/{id}/group` as
 * ONE POST; only a plain single-booking reschedule is a PATCH on the booking
 * itself — `group` must not fan out into per-member PATCHes, since the
 * container is a shared window and the whole visit moves in one transaction
 * behind one conflict check.
 *
 * A 409 is not toasted here: the conflicts go back to the caller, which names
 * them in a dialog offering "Move anyway" / "Pick another time" / "Merge".
 * Nothing needs reverting — the boxes render from the caller's own load, so a
 * refused move never left its slot.
 */
import { createOptimistic } from '$lib/utils/optimistic';
import { toastError } from '$lib/state/ui/toast.svelte';
import * as m from '$lib/paraglide/messages';
import type { MoveConflict, MoveOpts, MoveResult } from '../move-conflict';
import { availabilityRefusalMessage, refusalMessage } from './write-refusal';

export interface BookingMoverConfig {
  /** e.g. `/api/pos/appointments` or `/api/scheduling/bookings`. */
  apiBase: string;
  /** A move/status change failed for a reason OTHER than a 409 conflict (the
   *  caller supplies its own localized title, e.g. `toastError(m.sched_move_failed(), detail)`). */
  onError: (detail?: string) => void;
  /** Re-run the caller's load after a mutation lands. */
  refresh: () => Promise<void>;
}

export interface BookingMover {
  moveBooking(
    id: string,
    next: { start: string; end: string; resourceId: string },
    opts?: MoveOpts,
  ): Promise<MoveResult | void>;
  /** Optimistic (owner ask 2026-09-29: "go optimist on the UI feedback" —
   *  cancel/no-show paint immediately and revert + toast on a non-OK
   *  response, instead of waiting for the reload). */
  setStatus(id: string, status: string): Promise<void>;
  /** The status of the WHOLE event (every eligible service of the visit `id`
   *  belongs to) — `POST …/[id]/group { status }`, which the server applies
   *  member by member and reports `applied`/`skipped` for. Same optimistic
   *  overlay as `setStatus`, keyed on the id handed in (the visit's lead), so
   *  a box painting from `statusOf(lead.id, …)` flips immediately.
   *  Any booking status: `pending` un-confirms the accepted services (the
   *  board's Pending column), `accepted` confirms the pending ones, a terminal
   *  target closes whatever is still live. */
  setVisitStatus(id: string, status: string, reason?: string): Promise<void>;
  /** The status to render for `id`: the in-flight one while `setStatus` is
   *  pending, else `committed` (the booking's own server status). */
  statusOf(id: string, committed: string): string;
  pending(id: string): boolean;
  /** Restamp `groupSeq` for the whole visit, in the given order. `id` is any
   *  member of the visit — the server resolves its `groupId`, same as a plain
   *  `moveBooking` group op.
   *  TODO(handoff): no UI caller since the fan-out deck was deleted (ledger
   *  item 9). The server `{reorder}` contract is live and tested; wire this
   *  from the tray's Services section if service reordering is wanted back.
   *  Ledger: meta-repo proposals/2026-10-07-hub-calendar-single-event-services.md */
  reorderVisit(id: string, ids: string[]): Promise<void>;
}

export function createBookingMover(config: BookingMoverConfig): BookingMover {
  async function moveBooking(
    id: string,
    next: { start: string; end: string; resourceId: string },
    opts?: MoveOpts,
  ): Promise<MoveResult | void> {
    const override = opts?.overrideConflicts ? { overrideConflicts: true } : {};
    const props = opts?.properties?.length ? { properties: opts.properties } : {};
    const groupBody =
      opts?.mergeWith !== undefined
        ? { withId: opts.mergeWith, ...override }
        : opts?.detach
          ? { detach: true, ...override }
          : opts?.group
            ? { move: next, ...props, ...override }
            : null;
    const res = await fetch(
      groupBody ? `${config.apiBase}/${id}/group` : `${config.apiBase}/${id}`,
      {
        method: groupBody ? 'POST' : 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(groupBody ?? { ...next, ...props, ...override }),
      },
    );
    if (!res.ok) {
      const j = (await res.json().catch(() => ({}))) as {
        error?: string;
        code?: string;
        message?: string;
        conflicts?: MoveConflict[];
      };
      if (res.status === 409 && j.conflicts?.length) return { conflicts: j.conflicts };
      config.onError(
        j.error === 'property'
          ? m.cal_move_property_refused({ code: j.code ?? j.message ?? `HTTP ${res.status}` })
          : refusalMessage(res.status, j, config.apiBase),
      );
    }
    await config.refresh();
  }

  const statusOverlay = createOptimistic<string>();

  /** Both status writes are the same optimistic overlay over one request; only
   *  the route and the body differ (the per-row PATCH vs the visit-wide POST). */
  async function commitStatus(
    id: string,
    status: string,
    url: string,
    init: RequestInit,
  ): Promise<void> {
    let refusal: string | undefined;
    let availability: string | undefined;
    const ok = await statusOverlay.run(id, status, async () => {
      const res = await fetch(url, init);
      if (!res.ok) {
        const j = (await res.json().catch(() => null)) as { error?: string } | null;
        availability = availabilityRefusalMessage(res.status, j, config.apiBase);
        if (res.status === 409) refusal = j?.error;
      }
      return res.ok;
    });
    if (!ok)
      toastError(
        availability ??
          (refusal === 'consumption_confirmation_required'
            ? m.sched_status_needs_consumption()
            : refusal === 'invalid_transition'
              ? m.sched_status_final()
              : m.sched_status_failed()),
      );
    await config.refresh();
  }

  const setStatus = (id: string, status: string): Promise<void> =>
    commitStatus(id, status, `${config.apiBase}/${id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status }),
    });

  // `reason` is OMITTED when absent, not sent as null: the group body is a
  // `strictObject` whose `reason` is an optional STRING.
  const setVisitStatus = (id: string, status: string, reason?: string): Promise<void> =>
    commitStatus(id, status, `${config.apiBase}/${id}/group`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(reason ? { status, reason } : { status }),
    });

  async function reorderVisit(id: string, ids: string[]): Promise<void> {
    const res = await fetch(`${config.apiBase}/${id}/group`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reorder: ids }),
    });
    if (!res.ok) {
      const j = (await res.json().catch(() => null)) as { message?: string } | null;
      config.onError(
        availabilityRefusalMessage(res.status, j, config.apiBase) ??
          j?.message ??
          `HTTP ${res.status}`,
      );
    }
    await config.refresh();
  }

  return {
    moveBooking,
    setStatus,
    setVisitStatus,
    statusOf: (id, committed) => statusOverlay.get(id, committed),
    pending: (id) => statusOverlay.isPending(id),
    reorderVisit,
  };
}
