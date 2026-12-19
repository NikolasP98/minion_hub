// @vitest-environment happy-dom
import { cleanup, render, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import FlowList from './+page.svelte';

const fixture = vi.hoisted(() => ({
  data: { activeOrgId: 'org-a' as string | null },
  sendRequest: vi.fn(),
}));

vi.mock('$app/state', () => ({ page: { data: fixture.data } }));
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
const fetcher = vi.fn((input: string, _init?: RequestInit) =>
  Promise.resolve(
    Response.json(
      input === '/api/flows'
        ? { flows: [] }
        : input === '/api/flow-groups'
          ? { groups: [] }
          : { groupsCreated: 0 },
    ),
  ),
);
const reconcileCalls = () => fetcher.mock.calls.filter(([url]) => url === '/api/flows/reconcile');

beforeEach(() => {
  fixture.data.activeOrgId = 'org-a';
  fixture.sendRequest.mockReset();
  fetcher.mockClear();
  vi.stubGlobal('fetch', fetcher);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('binds reconciliation to the org that requested the templates', async () => {
  fixture.sendRequest.mockResolvedValue({ plugins });
  render(FlowList);
  await waitFor(() => expect(reconcileCalls()).toHaveLength(1));
  const init = reconcileCalls()[0]![1]!;
  expect(new Headers(init.headers).get('x-hub-flow-org')).toBe('org-a');
});

it('drops a template list that arrives after the org changed', async () => {
  const { promise, resolve } = Promise.withResolvers<unknown>();
  fixture.sendRequest.mockReturnValue(promise);
  render(FlowList);
  await waitFor(() => expect(fixture.sendRequest).toHaveBeenCalledOnce());
  fixture.data.activeOrgId = 'org-b';
  resolve({ plugins });
  await new Promise((done) => setTimeout(done, 20));
  expect(reconcileCalls()).toEqual([]);
});
