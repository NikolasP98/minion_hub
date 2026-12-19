// @vitest-environment happy-dom
import { cleanup, render, waitFor } from '@testing-library/svelte';
import { flushSync } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { conn, page } from '../../../../tests/fixtures/flow-list-org/state.svelte';
import FlowList from './+page.svelte';

const fixture = vi.hoisted(() => ({ sendRequest: vi.fn() }));

vi.mock('$app/state', async () => import('../../../../tests/fixtures/flow-list-org/state.svelte'));
vi.mock(
  '$lib/state/gateway/connection.svelte',
  async () => import('../../../../tests/fixtures/flow-list-org/state.svelte'),
);
vi.mock('$lib/access/can.svelte', () => ({ canAct: () => true }));
vi.mock('$lib/navigation', () => ({ goto: vi.fn() }));
vi.mock('$lib/services/gateway.svelte', () => ({ sendRequest: fixture.sendRequest }));
vi.mock('posthog-js', () => ({ default: { capture: vi.fn() } }));
vi.mock('@sentry/sveltekit', () => ({ captureException: vi.fn() }));

const plugins = [
  {
    pluginId: 'aw',
    displayName: 'Alert Watcher',
    enabled: true,
    templates: [{ id: 'p', name: 'P', nodes: [], edges: [] }],
  },
];
type Pending = { url: string; org: string | null; init?: RequestInit; respond: () => void };
let pending: Pending[];
let hold: (url: string) => boolean;
const fetcher = vi.fn((url: string, init?: RequestInit) => {
  const org = page.data.activeOrgId;
  const body =
    url === '/api/flows'
      ? {
          flows: [{ id: `${org}-flow`, name: `${org} flow`, nodeCount: 0, updatedAt: 1 }],
        }
      : url === '/api/flow-groups'
        ? { groups: [] }
        : { groupsCreated: 0 };
  return new Promise<Response>((resolve) => {
    const entry = { url, org, init, respond: () => resolve(Response.json(body)) };
    if (hold(url)) pending.push(entry);
    else entry.respond();
  });
});
const reconciles = () =>
  fetcher.mock.calls
    .filter(([url]) => url === '/api/flows/reconcile')
    .map(([, init]) => new Headers(init?.headers).get('x-hub-flow-org'));

beforeEach(() => {
  page.data.activeOrgId = 'org-a';
  conn.connected = true;
  pending = [];
  hold = () => false;
  fixture.sendRequest.mockReset();
  fetcher.mockClear();
  vi.stubGlobal('fetch', fetcher);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('reconciles the new org once its gateway reconnects after an org switch', async () => {
  fixture.sendRequest.mockResolvedValue({ plugins });
  render(FlowList);
  await waitFor(() => expect(reconciles()).toEqual(['org-a']));
  // The old socket is still open when page data flips, then it is closed and replaced.
  fixture.sendRequest.mockRejectedValueOnce(new Error('disconnected'));
  page.data.activeOrgId = 'org-b';
  flushSync();
  await waitFor(() => expect(fixture.sendRequest).toHaveBeenCalledTimes(2));
  conn.connected = false;
  flushSync();
  await new Promise((done) => setTimeout(done, 0)); // the closed socket's rejection lands
  conn.connected = true;
  flushSync();
  await waitFor(() => expect(reconciles()).toEqual(['org-a', 'org-b']));
});

it('drops a flow list that arrives after the org changed', async () => {
  fixture.sendRequest.mockResolvedValue({ plugins: [] });
  hold = (url) => url === '/api/flows';
  const view = render(FlowList);
  await waitFor(() => expect(pending).toHaveLength(1));
  page.data.activeOrgId = 'org-b';
  flushSync();
  await waitFor(() => expect(pending).toHaveLength(2));
  pending.find((entry) => entry.org === 'org-b')!.respond();
  await view.findByRole('link', { name: 'org-b flow' });
  pending.find((entry) => entry.org === 'org-a')!.respond();
  await new Promise((done) => setTimeout(done, 20));
  expect(view.queryByRole('link', { name: 'org-a flow' })).toBeNull();
  expect(view.getByRole('link', { name: 'org-b flow' })).toBeTruthy();
});
