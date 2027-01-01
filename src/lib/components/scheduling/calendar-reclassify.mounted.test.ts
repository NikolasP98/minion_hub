// @vitest-environment happy-dom
/**
 * HC-011E — a reclassifying drag (a drop into another subcolumn of a custom
 * SELECT column) is ONE server command. Mounts the ACTUAL `/scheduling/calendar`
 * route in day view with the mobile-composition seed, one custom column with
 * two options as the subcolumn axis, and a stubbed `fetch`, then drives a real
 * pointer sequence across lanes (happy-dom lays nothing out, so the column
 * rects `beginDrag` measures are stubbed per column) and proves:
 *   1. success → exactly one PATCH carrying `start/end/resourceId` AND the
 *      `properties` write; no `PUT /api/tables/properties/values`; the overlay
 *      paints lane + time together and clears together.
 *   2. the property stage refused → the same single request; nothing moved: the
 *      box returns to its lane and time; the failure toast names the stage.
 *   3. the move stage refused (409 conflicts) → single request; lane and time
 *      both back (the server rolled the value back with the move); the conflict
 *      dialog's "Move anyway" retries with the SAME `properties` — the lane is
 *      never dropped from the retry, and never written on its own.
 *   4. spec 116 FR-014: a move request that THROWS (network drop) on the drop,
 *      on "Move anyway" or on the merge confirm leaves nothing painted and says
 *      the move failed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render,
  waitFor,
  within,
  type RenderResult,
} from '@testing-library/svelte';
import type { ComponentProps } from 'svelte';
import { page } from '$app/state';
import { assertPattern } from '$lib/a11y/assert-pattern';
import { preferenceKey } from '$lib/state/ui/scoped-preference.svelte';
import {
  EVENTS,
  EVENT_TYPES,
  FIXTURE_DAY,
  FIXTURE_TIME_ZONE,
  KINDS,
  RESOURCES,
  TAG_OPTIONS,
} from '../../../../tests/fixtures/mobile-composition/seed';
import { calendarWindowScope } from './calendar-window';
import { DEFAULT_PX_PER_HOUR } from './BookingCalendar.svelte';

const toastError = vi.fn();
vi.mock('$lib/state/ui/toast.svelte', async (original) => {
  const actual = await original<typeof import('$lib/state/ui/toast.svelte')>();
  return { ...actual, toastError: (...a: unknown[]) => toastError(...a) };
});
vi.mock('$app/state', async (original) => {
  const actual = await original<typeof import('$app/state')>();
  const { reactivePage } = await import('./__fixtures__/reactive-page.svelte');
  return { ...actual, page: reactivePage({ ...actual.page }) };
});
const { default: Calendar } =
  await import('../../../routes/(app)/scheduling/calendar/PageBody.svelte');

const PROP = '55555555-5555-4555-8555-555555555555';
const SUBJECT = 'r1-0'; // Paciente 1A, resource r1, 08:00–08:45 Lima
const seeded = EVENTS.find((b) => b.id === SUBJECT)!;
const definition = {
  id: PROP,
  tableId: 'scheduling.bookings',
  label: 'Room',
  type: 'select',
  rules: {
    type: 'select',
    options: [
      { id: 'a', label: 'Room A', color: null, archivedAt: null },
      { id: 'b', label: 'Room B', color: null, archivedAt: null },
    ],
  },
  hasDefault: false,
  defaultValue: null,
  archivedAt: null,
  version: 1,
};
const VERSION = 3;
const cell = (id: string, value: string) => ({
  propertyId: PROP,
  recordId: id,
  present: true,
  value,
  effectiveValue: value,
  version: VERSION,
  updatedAt: null,
});
/** Every seeded booking holds a value, so the axis has exactly two lanes. */
const bundle = (subjectValue: string, ids: string[]) => ({
  definitions: [definition],
  values: Object.fromEntries(
    ids.map((id) => [id, { [PROP]: cell(id, id === SUBJECT ? subjectValue : 'a') }]),
  ),
  recordAccess: Object.fromEntries(ids.map((id) => [id, { canEdit: true }])),
  canManage: false,
  canEdit: true,
});

const calendarScope = calendarWindowScope('org-a', FIXTURE_TIME_ZONE);
const data = (bookings = EVENTS) =>
  ({
    view: 'day',
    pageView: 'day',
    day: FIXTURE_DAY,
    orgTz: FIXTURE_TIME_ZONE,
    calendarScope,
    staff: [],
    kindId: null,
    showInheritedTags: true,
    resources: RESOURCES,
    kinds: KINDS,
    eventTypes: EVENT_TYPES,
    categories: [],
    hours: {},
    tagOptions: TAG_OPTIONS,
    bookings,
  }) as unknown as ComponentProps<typeof Calendar>['data'];

type Hold = { resolve: (r: Response) => void };
interface Net {
  patches: { url: string; body: Record<string, unknown> }[];
  puts: number;
  /** What the server holds for the subject — refetched after every command. */
  serverValue: string;
  outcome: 'ok' | 'property' | 'conflict' | 'closure' | 'throw';
  moved?: { start: string; end: string };
  hold: Hold | null;
}
let net: Net;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

beforeEach(() => {
  toastError.mockClear();
  page.data = {
    activeOrgId: 'org-a',
    user: { id: 'user-a' },
    permissions: { permissions: ['scheduling:view', 'scheduling:create', 'scheduling:edit'] },
  };
  page.status = 200;
  page.error = null;
  // Per-viewer calendar prefs are actor/org scoped (spec 012); seed through the real key.
  localStorage.setItem(
    preferenceKey('calendar:scheduling')!,
    JSON.stringify({ version: 1, subBy: `prop:${PROP}` }),
  );
  net = { patches: [], puts: 0, serverValue: 'a', outcome: 'ok', hold: null };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.startsWith('/api/tables/properties/values/query')) {
        const { recordIds } = JSON.parse(String(init?.body)) as { recordIds: string[] };
        return json(bundle(net.serverValue, recordIds));
      }
      if (url.startsWith('/api/tables/properties/values')) {
        net.puts += 1;
        return json({ message: 'unexpected standalone write' }, 500);
      }
      if (url.startsWith('/api/tables/properties'))
        return json({ definitions: [definition], canManage: false, canEdit: true });
      if (url.startsWith('/api/scheduling/calendar'))
        return json({
          calendarScope,
          bookings: net.moved
            ? EVENTS.map((booking) =>
                booking.id === SUBJECT ? { ...booking, ...net.moved } : booking,
              )
            : [],
          tagOptions: [],
        });
      if (
        url.startsWith('/api/scheduling/bookings/') &&
        net.outcome === 'throw' &&
        method !== 'GET'
      )
        throw new TypeError('Failed to fetch');
      if (url.startsWith('/api/scheduling/bookings/') && method === 'PATCH') {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        net.patches.push({ url, body });
        if (net.outcome === 'closure') {
          if (
            Array.isArray(body.confirmedClosureIds) &&
            body.confirmedClosureIds.includes('closure-1')
          ) {
            net.serverValue = 'b';
            net.moved = { start: String(body.start), end: String(body.end) };
            return json({ booking: { id: SUBJECT } });
          }
          return json(
            {
              code: 'agenda_closed',
              closures: [
                {
                  id: 'closure-1',
                  start: hourLater(seeded.start),
                  end: hourLater(seeded.end),
                  reason: 'Staff training',
                },
              ],
            },
            409,
          );
        }
        const answer =
          net.outcome === 'ok'
            ? (() => {
                net.serverValue = 'b';
                return json({ ok: true, cancelled: [], stockWarning: null, booking: null });
              })()
            : net.outcome === 'property'
              ? json(
                  { error: 'property', code: 'version_conflict', message: 'version_conflict' },
                  409,
                )
              : json(
                  {
                    error: 'conflict',
                    message: 'clash',
                    conflicts: [
                      {
                        id: 'r1-1',
                        title: 'Afinamiento facial',
                        start: seeded.start,
                        end: seeded.end,
                        resourceId: 'r1',
                      },
                    ],
                  },
                  409,
                );
        if (net.hold)
          return new Promise<Response>(
            (resolve) => (net.hold = { resolve: () => resolve(answer) }),
          );
        return answer;
      }
      return new Response(null, { status: 404 });
    }),
  );
  // happy-dom lays nothing out: give every column a 100px-wide rect at its
  // index so `beginDrag`'s `colRects` and `subAt` see two 50px lanes per column.
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement,
  ) {
    const parent = this.parentElement;
    const i =
      this.classList.contains('col') && parent
        ? Array.prototype.indexOf.call(parent.children, this)
        : -1;
    const left = i < 0 ? 0 : i * 100;
    const right = i < 0 ? 0 : left + 100;
    return {
      left,
      right,
      top: 0,
      bottom: 1000,
      x: left,
      y: 0,
      width: right - left,
      height: 1000,
      toJSON: () => ({}),
    } as DOMRect;
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  page.data = {};
});

/** The subject's box in its RESOURCE column (day view also draws an "All" column). */
function subjectBox(view: RenderResult<typeof Calendar>): HTMLElement {
  const boxes = [...view.container.querySelectorAll<HTMLElement>('.col:not(.is-all) .evt')];
  const box = boxes.find((el) => el.textContent?.includes(seeded.attendeeName!));
  if (!box) throw new Error('subject box not rendered');
  return box;
}
/** The subcolumn index the grid placed the box in (`data-sub` = `Placed.sub`,
 *  the attribute HC-017 put on the block; absent while there is only one
 *  lane, which the `waitFor`s below ride out). */
const laneOf = (box: HTMLElement) => Number(box.dataset.sub);
const topOf = (box: HTMLElement) => parseFloat(box.style.top);

async function mountWithLanes(bookings = EVENTS) {
  const view = render(Calendar, { data: data(bookings) });
  // Two lane heads under every column once the definition and values landed.
  await waitFor(() => {
    expect(
      view.container.querySelectorAll('.col:not(.is-all) .head-sub-cell').length,
    ).toBeGreaterThan(0);
  });
  await waitFor(() => expect(laneOf(subjectBox(view))).toBe(0));
  return view;
}

/** The lanes the session is showing, in paint order. Read from the DOM rather
 *  than assumed: HC-018's lane session is append-only, so the Unclassified lane
 *  the load window briefly produces (every booking reads null until the values
 *  land) stays for the session — a third lane this test must not mistake for
 *  Room B. */
function laneLabels(view: RenderResult<typeof Calendar>): string[] {
  const head = view.container.querySelector<HTMLElement>('.head-subs');
  if (!head) throw new Error('lane heads not rendered');
  return [...head.querySelectorAll<HTMLElement>('.head-sub-cell')].map(
    (el) => el.textContent?.trim() ?? '',
  );
}
/** Real pointer sequence: press on the box, cross into the lane LABELLED
 *  `label` one hour lower, release. The stubbed column rects are 100px wide at
 *  `i * 100`, split evenly across the lanes, so the target x is that lane's
 *  centre — never a hardcoded fraction. */
async function dragAcrossLane(view: RenderResult<typeof Calendar>, label = 'Room B', hours = 1) {
  const box = subjectBox(view);
  const col = box.closest<HTMLElement>('.col')!;
  const i = Array.prototype.indexOf.call(col.parentElement!.children, col);
  const lanes = laneLabels(view);
  const k = lanes.indexOf(label);
  if (k < 0) throw new Error(`lane "${label}" not among ${JSON.stringify(lanes)}`);
  const x = i * 100 + Math.round(((k + 0.5) / lanes.length) * 100);
  const handle = box.querySelector<HTMLElement>('.evt-in')!;
  const y = 300;
  await fireEvent.pointerDown(handle, {
    button: 0,
    pointerType: 'mouse',
    clientX: i * 100 + 10,
    clientY: y,
  });
  const dy = hours * DEFAULT_PX_PER_HOUR;
  await fireEvent.pointerMove(window, { clientX: x, clientY: y + dy });
  await fireEvent.pointerUp(window, { clientX: x, clientY: y + dy });
}

const hourLater = (iso: string) => new Date(new Date(iso).getTime() + 3_600_000).toISOString();
const expectedWrite = { propertyId: PROP, recordId: SUBJECT, value: 'b', expectedVersion: VERSION };

describe('reclassifying drag is one command (HC-011)', () => {
  it('returns a closed drop to its original slot on cancel, then commits on confirmation', async () => {
    net.outcome = 'closure';
    const view = await mountWithLanes();
    const opener = subjectBox(view);
    const before = topOf(opener);
    opener.focus();
    await dragAcrossLane(view);
    const warning = await view.findByRole('alertdialog');
    expect(within(warning).getByText(/Staff training/)).toBeTruthy();
    expect(topOf(subjectBox(view))).toBe(before);
    await waitFor(() => expect(warning.contains(document.activeElement)).toBe(true));
    await assertPattern(warning, 'alertdialog', {
      opener,
      press: (key) => {
        expect(key).toBe('Escape');
        // Happy-dom does not issue the native cancel event for Escape.
        warning.dispatchEvent(new Event('cancel', { cancelable: true }));
      },
    });
    await waitFor(() => expect(view.queryByRole('alertdialog')).toBeNull());
    expect(net.patches).toHaveLength(1);
    expect(topOf(subjectBox(view))).toBe(before);

    await dragAcrossLane(view);
    await view.findByRole('alertdialog');
    await fireEvent.click(view.getByRole('button', { name: 'Continue anyway' }));
    await waitFor(() => expect(net.patches).toHaveLength(3));
    expect(net.patches[2].body).toEqual({
      ...net.patches[1].body,
      confirmedClosureIds: ['closure-1'],
    });
    const moved = net.moved;
    expect(moved).toEqual({ start: hourLater(seeded.start), end: hourLater(seeded.end) });
    // SvelteKit's invalidation stub does not re-run the route load in a mount.
    await view.rerender({
      data: data(
        EVENTS.map((booking) => (booking.id === SUBJECT ? { ...booking, ...moved } : booking)),
      ),
    });
    await waitFor(() => expect(topOf(subjectBox(view))).toBe(before + DEFAULT_PX_PER_HOUR));
  });

  it('success: one PATCH with time + properties, overlay covers lane and time, both clear together', async () => {
    const view = await mountWithLanes();
    const before = topOf(subjectBox(view));
    net.hold = { resolve: () => {} };

    await dragAcrossLane(view);

    await waitFor(() => expect(net.patches).toHaveLength(1));
    expect(net.patches[0].url).toBe(`/api/scheduling/bookings/${SUBJECT}`);
    expect(net.patches[0].body).toEqual({
      start: hourLater(seeded.start),
      end: hourLater(seeded.end),
      resourceId: 'r1',
      properties: [expectedWrite],
    });
    // In flight: the box already sits in the new lane AT the new time.
    const inFlight = subjectBox(view);
    expect(laneOf(inFlight)).toBe(1);
    expect(topOf(inFlight)).toBe(before + DEFAULT_PX_PER_HOUR);

    net.hold!.resolve(new Response());
    // Settled: the lane comes from the store's re-read of server truth ('b');
    // the time from the page's reload (a no-op here, so the seeded slot).
    await waitFor(() => expect(topOf(subjectBox(view))).toBe(before));
    expect(laneOf(subjectBox(view))).toBe(1);
    expect(net.puts).toBe(0);
    expect(toastError).not.toHaveBeenCalled();
    expect(
      (fetch as ReturnType<typeof vi.fn>).mock.calls.filter(
        ([, i]) => (i as RequestInit)?.method === 'PATCH',
      ),
    ).toHaveLength(1);
  });

  it('property stage refused: one request, nothing moved (lane and time back), toast names the stage', async () => {
    net.outcome = 'property';
    const view = await mountWithLanes();
    const before = topOf(subjectBox(view));

    await dragAcrossLane(view);

    await waitFor(() => expect(net.patches).toHaveLength(1));
    expect(net.patches[0].body).toMatchObject({ properties: [expectedWrite] });
    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith(
        'Could not move the appointment',
        'The custom column value was refused (version_conflict); nothing was changed.',
      ),
    );
    await waitFor(() => expect(laneOf(subjectBox(view))).toBe(0));
    expect(topOf(subjectBox(view))).toBe(before);
    expect(net.puts).toBe(0);
    expect(net.patches).toHaveLength(1);
  });

  it('move stage refused (409 conflicts): lane and time back, dialog retries with the same properties', async () => {
    net.outcome = 'conflict';
    const view = await mountWithLanes();
    const before = topOf(subjectBox(view));

    await dragAcrossLane(view);

    await waitFor(() => expect(net.patches).toHaveLength(1));
    const dialogButton = await view.findByRole('button', { name: 'Move anyway' });
    // Refused as a whole: the box is back in its lane at its time, no toast.
    await waitFor(() => expect(laneOf(subjectBox(view))).toBe(0));
    expect(topOf(subjectBox(view))).toBe(before);
    expect(toastError).not.toHaveBeenCalled();
    expect(net.puts).toBe(0);

    net.outcome = 'ok';
    await fireEvent.click(dialogButton);
    await waitFor(() => expect(net.patches).toHaveLength(2));
    expect(net.patches[1].body).toEqual({
      start: hourLater(seeded.start),
      end: hourLater(seeded.end),
      resourceId: 'r1',
      properties: [expectedWrite],
      overrideConflicts: true,
    });
    await waitFor(() => expect(laneOf(subjectBox(view))).toBe(1));
    expect(net.puts).toBe(0);
  });
});

describe('a move request that throws snaps back and says so (spec 116 FR-014)', () => {
  const moveFailed = (view: RenderResult<typeof Calendar>) =>
    view
      .getAllByRole('alert')
      .some((el) => el.textContent?.includes('Could not move the appointment'));

  it('drop: lane and time back, the move-failed message shown', async () => {
    net.outcome = 'throw';
    const view = await mountWithLanes();
    const before = topOf(subjectBox(view));

    await dragAcrossLane(view);

    await waitFor(() => expect(moveFailed(view)).toBe(true));
    expect(laneOf(subjectBox(view))).toBe(0);
    expect(topOf(subjectBox(view))).toBe(before);
  });

  it('"Move anyway": lane and time back, the move-failed message shown', async () => {
    net.outcome = 'conflict';
    const view = await mountWithLanes();
    const before = topOf(subjectBox(view));
    await dragAcrossLane(view);
    const dialogButton = await view.findByRole('button', { name: 'Move anyway' });
    await waitFor(() => expect(laneOf(subjectBox(view))).toBe(0));

    net.outcome = 'throw';
    await fireEvent.click(dialogButton);

    await waitFor(() => expect(moveFailed(view)).toBe(true));
    expect(laneOf(subjectBox(view))).toBe(0);
    expect(topOf(subjectBox(view))).toBe(before);
  });

  it('merge confirm: nothing painted, the dialog keeps the failure and its retry', async () => {
    // The subject's client also holds r1-1 on the same chair, so dropping onto
    // it asks to merge the two into one visit.
    const bookings = EVENTS.map((b) =>
      b.id === 'r1-1' ? { ...b, attendeeName: seeded.attendeeName } : b,
    );
    const target = EVENTS.find((b) => b.id === 'r1-1')!;
    const hours = (Date.parse(target.start) - Date.parse(seeded.start)) / 3_600_000;
    net.outcome = 'throw';
    const view = await mountWithLanes(bookings);
    const before = topOf(subjectBox(view));

    await dragAcrossLane(view, 'Room A', hours);
    await fireEvent.click(await view.findByRole('button', { name: 'Merge' }));

    await waitFor(() =>
      expect(
        view
          .getAllByRole('alert')
          .some((el) => el.textContent?.includes('Could not merge these appointments')),
      ).toBe(true),
    );
    expect(view.getByRole('button', { name: 'Merge' })).toBeTruthy();
    expect(topOf(subjectBox(view))).toBe(before);
    expect(laneOf(subjectBox(view))).toBe(0);
  });
});
