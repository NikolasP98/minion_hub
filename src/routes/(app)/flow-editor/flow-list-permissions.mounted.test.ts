// @vitest-environment happy-dom
import { cleanup, render, waitFor } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';
import { flushSync } from 'svelte';
import {
  publishGatewaySessionOwner,
  retireGatewaySessionOwner,
} from '$lib/services/gateway/session-owner.svelte';
import FlowList from './+page.svelte';

const fixture = vi.hoisted(() => ({
  permissions: ['flows:view'],
  goto: vi.fn(),
  sendRequest: vi.fn(),
  activeOrgId: 'alpha',
  setOrg: (_org: string) => {},
}));

vi.mock('$app/state', async () => {
  const { createSubscriber } = await import('svelte/reactivity');
  let update: (() => void) | undefined;
  const subscribe = createSubscriber((notify) => {
    update = notify;
    return () => {
      update = undefined;
    };
  });
  fixture.setOrg = (org) => {
    fixture.activeOrgId = org;
    update?.();
  };
  return {
    page: {
      get data() {
        subscribe();
        return { activeOrgId: fixture.activeOrgId, user: { id: 'alice' } };
      },
    },
  };
});
vi.mock('$lib/access/can.svelte', () => ({
  canAct: (module: string, action: string) => fixture.permissions.includes(`${module}:${action}`),
}));
vi.mock('$lib/navigation', () => ({ goto: fixture.goto }));
vi.mock('$lib/services/gateway.svelte', () => ({ sendRequest: fixture.sendRequest }));
vi.mock('posthog-js', () => ({ default: { capture: vi.fn() } }));
vi.mock('@sentry/sveltekit', () => ({ captureException: vi.fn() }));

afterEach(() => {
  cleanup();
  retireGatewaySessionOwner();
  fixture.setOrg('alpha');
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it('lists saved flows without offering or attempting any writes for a view-only member', async () => {
  fixture.permissions = ['flows:view'];
  fixture.sendRequest.mockResolvedValue({ plugins: [] });
  const fetcher = vi.fn((input: string, _init?: RequestInit) =>
    Promise.resolve(
      Response.json(
        input === '/api/flows'
          ? {
              flows: [
                {
                  id: 'intake',
                  name: 'Customer intake',
                  nodeCount: 2,
                  updatedAt: 123,
                  groupId: 'g',
                },
              ],
            }
          : { groups: [{ id: 'g', name: 'Customer service', createdAt: 123 }] },
      ),
    ),
  );
  vi.stubGlobal('fetch', fetcher);

  const view = render(FlowList);
  const link = await view.findByRole('link', { name: 'Customer intake' });
  expect(link.getAttribute('href')).toContain('/flow-editor/intake');
  expect(view.getByText('Read only')).toBeTruthy();
  expect(
    view.queryByRole('button', { name: /new flow|new group|rename group|delete/i }),
  ).toBeNull();
  expect(fixture.sendRequest).not.toHaveBeenCalled();
  expect(fetcher.mock.calls).toEqual([
    ['/api/flows', undefined],
    ['/api/flow-groups', undefined],
  ]);
});

it('waits for the current authenticated org gateway and discards departed template work', async () => {
  fixture.permissions = ['flows:view', 'flows:edit'];
  const previous = Promise.withResolvers<unknown>();
  fixture.sendRequest.mockImplementationOnce(() => previous.promise);
  const publish = (orgId: string, request: (method: string) => Promise<unknown>) =>
    publishGatewaySessionOwner({
      actorId: 'alice',
      orgId,
      hostId: orgId,
      hostUrl: 'wss://fixture.invalid',
      methods: ['flows.templates.list'],
      current: () => true,
      request,
    });
  const original = vi.fn(() => previous.promise);
  const current = vi.fn(async () => ({ plugins: [] }));
  publish('alpha', original);

  const reconcile = vi.fn();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (path: string, init?: RequestInit) => {
      if (path === '/api/flows/reconcile') {
        reconcile(init);
        return Response.json({});
      }
      return Response.json(path === '/api/flows' ? { flows: [] } : { groups: [] });
    }),
  );

  render(FlowList);
  await waitFor(() =>
    expect(original.mock.calls.length + fixture.sendRequest.mock.calls.length).toBe(1),
  );
  flushSync(() => fixture.setOrg('beta'));
  previous.resolve({ plugins: [] });
  await Promise.resolve();
  flushSync();
  expect(reconcile).not.toHaveBeenCalled();

  flushSync(() => publish('beta', current));
  await waitFor(() => expect(reconcile).toHaveBeenCalledTimes(1));
  expect(current).toHaveBeenCalledExactlyOnceWith('flows.templates.list', {});
  expect(new Headers(reconcile.mock.calls[0]?.[0]?.headers).get('x-hub-flow-org')).toBe('beta');
});
