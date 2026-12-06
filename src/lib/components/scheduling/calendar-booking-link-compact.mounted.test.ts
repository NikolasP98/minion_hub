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
import { cleanup, render } from '@testing-library/svelte';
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
