// @vitest-environment happy-dom
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';
import Editor from './+page.svelte';
import { flowEditorState, loadFlow } from '$lib/state/features/flow-editor.svelte';

const fixture = vi.hoisted(() => ({
  send: vi.fn(),
  page: { params: { id: 'flow-a' }, data: { activeOrgId: 'alpha' } },
}));
vi.mock('$app/state', () => ({ page: fixture.page }));
vi.mock('$lib/nav/back-nav.svelte', () => ({
  createBackNav: () => ({ go: () => {}, label: 'Back' }),
}));
vi.mock('$lib/access/can.svelte', () => ({ canAct: () => true }));
vi.mock('$lib/services/gateway.svelte', () => ({ sendRequest: fixture.send }));
vi.mock('$lib/services/gateway-rpc', () => ({
  getClient: () => null,
  captureGatewayRequests: () => fixture.send,
}));
vi.mock('$lib/state/gateway', () => ({ conn: { connected: false } }));
vi.mock('$lib/components/flow-editor/FlowCanvas.svelte', () => ({ default: () => {} }));
vi.mock('$lib/components/flow-editor/FlowSidebar.svelte', () => ({ default: () => {} }));
vi.mock('$lib/components/flow-editor/FlowCopilotPanel.svelte', () => ({ default: () => {} }));
vi.mock('posthog-js', () => ({ default: { capture: vi.fn() } }));
vi.mock('@sentry/sveltekit', () => ({ captureException: vi.fn() }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  fixture.send.mockReset();
  fixture.page.data.activeOrgId = 'alpha';
});

it.each([false, true])(
  'never retargets activation or compensation to B (org switch %s)',
  async (switchedOrg) => {
    let finish!: () => void;
    fixture.send.mockReturnValueOnce(new Promise<void>((resolve) => (finish = resolve)));
    fixture.send.mockResolvedValue(undefined);
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'PUT')
        return Response.json({ error: 'fixture refusal' }, { status: 409 });
      return Response.json({
        flow: {
          name: url,
          active: false,
          edges: [],
          nodes: [
            {
              id: 'schedule',
              type: 'schedule',
              position: { x: 0, y: 0 },
              data: { every: 1, unit: 'days' },
            },
          ],
        },
      });
    });
    vi.stubGlobal('fetch', fetcher);
    const view = render(Editor);
    await fireEvent.click(await view.findByRole('button', { name: 'Activate' }));
    expect(fixture.send).toHaveBeenCalledTimes(1);
    if (switchedOrg) fixture.page.data.activeOrgId = 'beta';
    await loadFlow('flow-b');
    finish();
    await waitFor(() => expect(fixture.send).toHaveBeenCalledTimes(2));
    expect(
      fetcher.mock.calls.filter(([, init]) => init?.method === 'PUT').map(([url]) => url),
    ).toEqual(switchedOrg ? [] : ['/api/flows/flow-a']);
    expect(fixture.send.mock.calls[1]).toEqual(['flows.schedule.unregister', { flowId: 'flow-a' }]);
    expect(flowEditorState.flowActive).toBe(false);
  },
);
