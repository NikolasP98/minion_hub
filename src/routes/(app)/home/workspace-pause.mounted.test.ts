// @vitest-environment happy-dom
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ComponentProps } from 'svelte';

const fakes = vi.hoisted(() => ({ send: vi.fn(), conn: { connected: true } }));
vi.mock('@sentry/sveltekit', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock('$lib/services/gateway-rpc', async (original) => ({
  ...(await original<object>()),
  sendRequest: (method: string) =>
    method === 'myAgent.feedToday' ? fakes.send() : Promise.resolve({}),
}));
vi.mock('$lib/state/gateway', async (original) => ({
  ...(await original<object>()),
  conn: fakes.conn,
}));
import Home from './+page.svelte';

const calendarItems = [
  {
    id: 'cal',
    sourceEmail: 'fixture@example.test',
    title: 'Mock Calendar fixture',
    startsAt: '2099-12-12T12:00:00Z',
    endsAt: '2099-12-12T12:30:00Z',
    isAllDay: false,
    location: null,
    htmlLink: null,
    recurring: false,
    shared: false,
  },
];
const emailItems = [
  {
    id: 'gmail',
    sourceEmail: 'fixture@example.test',
    fromName: 'Mock sender',
    subject: 'Mock Gmail fixture',
    receivedAt: '2099-12-12T12:00:00Z',
  },
];
const observations = [
  {
    id: 3,
    channel: 'slack',
    direction: 'inbound',
    agentId: 'fixture-agent',
    observedAt: Date.now(),
    contentPreview: 'Ordinary Slack fixture',
  },
];
const reply = { calendarItems, emailItems, observations };
function data(calendar: boolean, gmail: boolean): ComponentProps<typeof Home>['data'] {
  return {
    userName: 'Fixture',
    greeting: 'Hello',
    openedIds: [],
    workspace: { calendar, gmail },
  };
}
beforeEach(() => {
  fakes.conn.connected = true;
  fakes.send.mockReset();
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(null, { status: 503 })),
  );
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

it.each([
  [true, true],
  [true, false],
  [false, true],
  [false, false],
])(
  'renders only the synthetic eligible branches (%s Calendar, %s Gmail) and preserves Slack activity',
  async (calendar, gmail) => {
    fakes.send.mockResolvedValueOnce(reply);
    const view = render(Home, { props: { data: data(calendar, gmail) } });
    await view.findByText('Ordinary Slack fixture');
    expect(Boolean(view.queryByText('Mock Calendar fixture'))).toBe(calendar);
    expect(Boolean(view.queryByText('Mock Gmail fixture'))).toBe(gmail);
    expect(view.container.querySelectorAll('.feed-grid > .feed-section')).toHaveLength(
      Number(calendar) + Number(gmail),
    );
    if (!calendar && !gmail) {
      expect(view.container.querySelector('.feed-group, .feed-grid, .feed-toggle')).toBeNull();
    }
  },
);

it('retains legacy snapshot bytes but paints only ordinary cached observations while offline', async () => {
  fakes.conn.connected = false;
  const cached = JSON.stringify({ ...reply, at: Date.now() });
  localStorage.setItem('minion:my-agent:feed-snapshot', cached);
  const view = render(Home, { props: { data: data(false, false) } });
  await view.findByText('Ordinary Slack fixture');
  expect(view.queryByText('Mock Calendar fixture')).toBeNull();
  expect(view.queryByText('Mock Gmail fixture')).toBeNull();
  expect(localStorage.getItem('minion:my-agent:feed-snapshot')).toBe(cached);
  expect(fakes.send).not.toHaveBeenCalled();
});

it('clears an open card when the service becomes unavailable', async () => {
  fakes.send.mockResolvedValueOnce(reply);
  const view = render(Home, { props: { data: data(true, false) } });
  await fireEvent.click(await view.findByText('Mock Calendar fixture'));
  await waitFor(() => expect(document.querySelector('dialog[open]')).toBeTruthy());
  await view.rerender({ data: data(false, false) });
  expect(view.queryByText('Mock Calendar fixture')).toBeNull();
  expect(document.querySelector('dialog[open]')).toBeNull();
});

it('does not paint a held older Gateway reply after availability changes', async () => {
  let release!: (result: unknown) => void;
  fakes.send.mockReturnValueOnce(
    new Promise((resolve) => {
      release = resolve;
    }),
  );
  const view = render(Home, { props: { data: data(true, true) } });
  await waitFor(() => expect(fakes.send).toHaveBeenCalledTimes(1));
  await view.rerender({ data: data(false, false) });
  release(reply);
  await view.findByText('Ordinary Slack fixture');
  expect(view.queryByText('Mock Calendar fixture')).toBeNull();
  expect(view.queryByText('Mock Gmail fixture')).toBeNull();
});
