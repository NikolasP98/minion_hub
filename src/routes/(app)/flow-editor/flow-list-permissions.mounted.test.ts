// @vitest-environment happy-dom
import { cleanup, render } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';
import FlowList from './+page.svelte';

const fixture = vi.hoisted(() => ({
  permissions: ['flows:view'],
  goto: vi.fn(),
  sendRequest: vi.fn(),
}));

vi.mock('$lib/access/can.svelte', () => ({
  canAct: (module: string, action: string) => fixture.permissions.includes(`${module}:${action}`),
}));
vi.mock('$lib/navigation', () => ({ goto: fixture.goto }));
vi.mock('$lib/services/gateway.svelte', () => ({ sendRequest: fixture.sendRequest }));
vi.mock('posthog-js', () => ({ default: { capture: vi.fn() } }));
vi.mock('@sentry/sveltekit', () => ({ captureException: vi.fn() }));

afterEach(() => {
  cleanup();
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
