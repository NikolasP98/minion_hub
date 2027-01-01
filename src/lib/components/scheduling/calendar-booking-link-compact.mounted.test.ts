// @vitest-environment happy-dom
/**
 * Spec 139 T031 on the phone layout (spec 145): `?booking=<id>` opens the drawer once and
 * then leaves the address, while the phone's own `view=day` write lands too. Both writes
 * are shallow `replaceState`s; SvelteKit's `replaceState` does not update `page.url`, so a
 * writer that rebuilds the query from `page.url` puts back what the other one removed and
 * a reload reopens the drawer. The mock below behaves the same way: it moves the address
 * (`history`) and leaves `page.url` alone.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/svelte';
import type { ComponentProps } from 'svelte';
import { page } from '$app/state';
import {
  EVENTS,
  EVENT_TYPES,
  FIXTURE_DAY,
  FIXTURE_TIME_ZONE,
  KINDS,
  RESOURCES,
  TAG_OPTIONS,
  VISIT_MEMBER_ID,
} from '../../../../tests/fixtures/mobile-composition/seed';
import { calendarWindowScope } from './calendar-window';

vi.mock('$app/state', async (original) => {
  const actual = await original<typeof import('$app/state')>();
  const { reactivePage } = await import('./__fixtures__/reactive-page.svelte');
  return { ...actual, page: reactivePage({ ...actual.page }) };
});
vi.mock('$app/navigation', async (original) => {
  const actual = await original<typeof import('$app/navigation')>();
  return {
    ...actual,
    goto: vi.fn(async () => {}),
    invalidate: vi.fn(async () => {}),
    replaceState: vi.fn((url: string) => history.replaceState({}, '', url)),
  };
});
vi.mock('$lib/state/ui/phone.svelte', () => ({ phone: { current: true } }));
vi.mock('$lib/components/scheduling/BookingCalendar.svelte', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  default: (await import('./__fixtures__/AnchorProbe.svelte')).default,
}));
const { default: SchedulingCalendar } =
  await import('../../../routes/(app)/scheduling/calendar/PageBody.svelte');
const { default: PosCalendar } =
  await import('../../../routes/(app)/pos/appointments/PageBody.svelte');

const calendarScope = calendarWindowScope('org-a', FIXTURE_TIME_ZONE);
const data = {
  view: 'week',
  pageView: 'week',
  viewInUrl: false,
  phoneHint: true,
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
  bookings: EVENTS,
} as unknown as ComponentProps<typeof SchedulingCalendar>['data'];

const posData = {
  ...data,
  openShift: null,
  pending: [],
  invoices: [],
  accrualSummaries: [],
  closures: [],
  posSettings: {},
  schedulingEnabled: true,
} as unknown as ComponentProps<typeof PosCalendar>['data'];

function startAt(path: string) {
  const start = `${path}?date=${FIXTURE_DAY}&booking=bk-1`;
  history.replaceState({}, '', start);
  page.url = new URL(start, location.origin) as unknown as typeof page.url;
}

beforeEach(() => {
  page.state = {};
  page.data = {
    activeOrgId: 'org-a',
    user: { id: 'user-a' },
    permissions: {
      permissions: [
        'scheduling:view',
        'scheduling:create',
        'scheduling:edit',
        'pos:view',
        'pos:create',
        'pos:edit',
        'pos.appointments:view',
      ],
    },
  };
  page.status = 200;
  page.error = null;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) =>
      /^\/api\/(scheduling\/calendar|pos\/appointments)\?/.test(String(input))
        ? Response.json({
            calendarScope,
            bookings: [],
            invoices: [],
            accrualSummaries: [],
            tagOptions: [],
            closures: [],
          })
        : new Response(null, { status: 404 }),
    ),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  page.data = {};
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

describe.each([
  [
    '/scheduling/calendar',
    () => render(SchedulingCalendar, { data }),
    '/api/scheduling/bookings/bk-1',
  ],
  ['/pos/appointments', () => render(PosCalendar, { data: posData }), '/api/pos/appointments/bk-1'],
])('appointment link on the phone calendar %s', (path, mount, detailUrl) => {
  it('opens the drawer, then the address keeps view=day and the date but no booking=', async () => {
    startAt(path);
    mount();
    await settle();

    // The drawer opened on the linked appointment: it asked for it.
    expect(vi.mocked(fetch).mock.calls.map(([u]) => String(u))).toContain(detailUrl);
    const params = new URLSearchParams(location.search);
    expect(params.get('booking')).toBeNull();
    expect(params.get('view')).toBe('day');
    expect(params.get('date')).toBe(FIXTURE_DAY);
  });
});

describe('POS visit menu closure confirmation', () => {
  it.each([false, true])(
    'stops on cancel and resumes all separations on confirm (%s)',
    async (confirm) => {
      const start = `/pos/appointments?date=${FIXTURE_DAY}`;
      history.replaceState({}, '', start);
      page.url = new URL(start, location.origin) as unknown as typeof page.url;
      const visit = EVENTS.filter((row) => row.groupId === 'g-visit');
      const bookings: typeof posData.bookings = [
        ...visit,
        { ...visit[1], id: 'third-service', groupSeq: 2 },
      ].map((row) => ({
        ...row,
        attendeePhone: row.attendeePhone ?? null,
        partyId: row.partyId ?? null,
        productId: row.productId ?? null,
        notes: row.notes ?? null,
        checkup: row.checkup ?? false,
        reconfirm: row.reconfirm ?? false,
        groupId: row.groupId ?? null,
        groupSeq: row.groupSeq ?? null,
        groupLength: row.groupLength ?? null,
        tags: row.tags ?? [],
        kindId: row.kindId ?? null,
        category: row.category ?? null,
        categoryColor: row.categoryColor ?? null,
        paid: false,
        funding: 'cash' as const,
        tickets: [],
      }));
      const originalFetch = vi.mocked(fetch).getMockImplementation()!;
      const writes: Array<{ url: string; body: unknown }> = [];
      vi.mocked(fetch).mockImplementation(async (input, init) => {
        const url = String(input);
        if (url.endsWith('/group')) {
          writes.push({ url, body: JSON.parse(String(init?.body)) });
          if (!String(init?.body).includes('closure-1')) {
            return Response.json(
              {
                code: 'agenda_closed',
                closures: [
                  {
                    id: 'closure-1',
                    start: visit[0].start,
                    end: visit[0].end,
                    reason: 'Staff training',
                  },
                ],
              },
              { status: 409 },
            );
          }
          return Response.json({ ok: true });
        }
        if (url.startsWith('/api/pos/appointments?')) {
          return Response.json({
            calendarScope,
            bookings,
            invoices: [],
            accrualSummaries: [],
            tagOptions: [],
            closures: [],
          });
        }
        return originalFetch(input, init);
      });
      const view = render(PosCalendar, { data: { ...posData, bookings } });
      await fireEvent.click(await view.findByRole('button', { name: 'Open visit menu' }));
      const split = await view.findByRole('menuitem', { name: 'Split' });
      await fireEvent.keyDown(split, { key: 'ArrowRight' });
      await fireEvent.click(await view.findByRole('menuitem', { name: 'Split all' }));
      const warning = await view.findByRole('alertdialog');
      expect(warning.textContent).toContain('Staff training');
      expect(writes).toEqual([
        {
          url: `/api/pos/appointments/${VISIT_MEMBER_ID}/group`,
          body: { detach: true, overrideConflicts: true },
        },
      ]);
      await fireEvent.click(
        within(warning).getByRole('button', { name: confirm ? 'Continue anyway' : 'Cancel' }),
      );
      await waitFor(() => expect(view.queryByRole('alertdialog')).toBeNull());
      if (confirm) {
        await waitFor(() => expect(writes).toHaveLength(3));
        expect(writes[1]).toEqual({
          url: writes[0].url,
          body: { detach: true, overrideConflicts: true, confirmedClosureIds: ['closure-1'] },
        });
        expect(writes[2]).toEqual({
          url: '/api/pos/appointments/third-service/group',
          body: writes[1].body,
        });
      } else {
        await settle();
        expect(writes).toHaveLength(1);
      }
    },
  );
});
