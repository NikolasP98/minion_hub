// @vitest-environment happy-dom
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { tick, type ComponentProps } from 'svelte';
import {
  publishGatewaySessionOwner,
  retireGatewaySessionOwner,
} from '$lib/services/gateway/session-owner.svelte';
import Home from './+page.svelte';
import { page } from '../../../../tests/fixtures/pending-submission/page.svelte';
import type { CalendarItem } from '$lib/services/my-agent-rpc';

const fixture = vi.hoisted(() => ({
  getFeedToday: vi.fn(),
  conn: { connected: false },
  host: { id: 'fixture-gateway', url: 'wss://fixture.test/gateway' },
}));
vi.mock('$app/state', () => import('../../../../tests/fixtures/pending-submission/page.svelte'));
vi.mock('$lib/state/features/hosts.svelte', async (original) => ({
  ...(await original<typeof import('$lib/state/features/hosts.svelte')>()),
  getActiveHost: () => fixture.host,
}));
vi.mock('$lib/services/my-agent-rpc', async (original) => ({
  ...(await original<typeof import('$lib/services/my-agent-rpc')>()),
  getFeedToday: fixture.getFeedToday,
}));
vi.mock('$lib/state/gateway', async (original) => ({
  ...(await original<typeof import('$lib/state/gateway')>()),
  conn: fixture.conn,
}));
vi.mock('@sentry/sveltekit', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));

const props = {
  data: { userName: 'Fixture', greeting: 'Hello', openedIds: [] },
} as unknown as ComponentProps<typeof Home>;
const feed = (contentPreview: string, calendarItems: CalendarItem[] = []) => ({
  observations: [{ id: 1, channel: 'slack', observedAt: Date.now(), contentPreview }],
  calendarItems,
  emailItems: [],
});
function viewAs(actorId: string, orgId: string, hostId: string) {
  fixture.host = { ...fixture.host, id: hostId };
  page.data = { ...page.data, user: { ...page.data.user, id: actorId }, activeOrgId: orgId };
}

function connect(actorId: string, orgId = 'fixture-org', hostId = 'fixture-gateway') {
  viewAs(actorId, orgId, hostId);
  fixture.conn.connected = true;
  publishGatewaySessionOwner({
    actorId,
    orgId,
    hostId,
    hostUrl: 'wss://fixture.test/gateway',
    current: () => true,
    request: async () => ({}),
    methods: null,
  });
}

beforeEach(() => {
  fixture.getFeedToday.mockReset();
  fixture.conn.connected = false;
  viewAs('actor-a', 'fixture-org', 'fixture-gateway');
  retireGatewaySessionOwner();
  const storage = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      storage.set(key, value);
    },
    removeItem: (key: string) => {
      storage.delete(key);
    },
    clear: () => storage.clear(),
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(null, { status: 503 })),
  );
});
afterEach(() => {
  cleanup();
  retireGatewaySessionOwner();
  localStorage.clear();
  vi.unstubAllGlobals();
});

it('discards old feed snapshots on mount', async () => {
  const keys = ['minion:my-agent:feed-snapshot', 'minion:my-agent:observation-snapshot'];
  for (const key of keys)
    localStorage.setItem(key, JSON.stringify({ ...feed('Old snapshot'), at: Date.now() }));
  const view = render(Home, { props });
  await tick();
  expect(view.queryByText('Old snapshot')).toBeNull();
  expect(keys.map((key) => localStorage.getItem(key))).toEqual([null, null]);
});

it('retires visible cards and a pending reply when the authenticated Gateway owner changes', async () => {
  const first = feed('First owner activity');
  const stale = feed('Late activity');
  const second = feed('Second owner activity');
  let release!: (rows: typeof stale) => void;
  fixture.conn.connected = true;
  fixture.getFeedToday
    .mockResolvedValueOnce(first)
    .mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      }),
    )
    .mockResolvedValueOnce(second);
  connect('actor-a');
  const view = render(Home, { props });
  await view.findByText('First owner activity');

  connect('actor-a', 'next-org');
  await waitFor(() => expect(fixture.getFeedToday).toHaveBeenCalledTimes(2));
  expect(view.queryByText('First owner activity')).toBeNull();
  connect('actor-b', 'next-org', 'next-gateway');
  await view.findByText('Second owner activity');
  release(stale);
  await tick();
  expect(view.queryByText('Late activity')).toBeNull();
  expect(view.getByText('Second owner activity')).toBeTruthy();
});

it('keeps the same viewer’s cards and open event through a reconnect', async () => {
  const event = {
    id: 'fixture-event',
    title: 'Fixture appointment',
    sourceEmail: 'fixture@example.test',
    startsAt: new Date(Date.now() + 5 * 60_000).toISOString(),
    endsAt: new Date(Date.now() + 35 * 60_000).toISOString(),
    isAllDay: false,
    location: null,
    htmlLink: null,
  } satisfies CalendarItem;
  let release!: (rows: ReturnType<typeof feed>) => void;
  fixture.getFeedToday.mockResolvedValueOnce(feed('Before reconnect', [event])).mockReturnValueOnce(
    new Promise((resolve) => {
      release = resolve;
    }),
  );
  connect('actor-a');
  const view = render(Home, { props });
  await view.findByText('Before reconnect');
  await fireEvent.click(await view.findByText(event.title));
  expect(await view.findByRole('dialog')).toBeTruthy();

  fixture.conn.connected = false;
  retireGatewaySessionOwner();
  await tick();
  expect(view.queryByText('Before reconnect')).toBeTruthy();
  expect(view.queryByRole('dialog')).toBeTruthy();

  connect('actor-a');
  await waitFor(() => expect(fixture.getFeedToday).toHaveBeenCalledTimes(2));
  expect(view.getByRole('dialog')).toBeTruthy();
  release(feed('After reconnect', [event]));
  expect(await view.findByText('After reconnect')).toBeTruthy();

  fixture.conn.connected = false;
  retireGatewaySessionOwner();
  viewAs('actor-b', 'next-org', 'next-gateway');
  await tick();
  expect(view.queryByText('After reconnect')).toBeNull();
  expect(view.queryByRole('dialog')).toBeNull();
});
