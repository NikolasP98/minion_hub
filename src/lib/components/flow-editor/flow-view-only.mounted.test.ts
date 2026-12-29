// @vitest-environment happy-dom
import { pluginNavState } from '$lib/state/plugin-nav.svelte';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import FlowActionIsland from './FlowActionIsland.svelte';
import {
  deleteNode,
  duplicateNode,
  flowEditorState,
  loadFlow,
  markDirty,
  runFlow,
  saveFlow,
  setEdges,
  setNodes,
  updateNodeConfig,
  updateNodeData,
  type FlowNode,
} from '$lib/state/features/flow-editor.svelte';

const auth = vi.hoisted(() => ({ edit: false, sendRequest: vi.fn(), data: { activeOrgId: '' } }));
vi.mock('$app/state', () => ({ page: { data: auth.data } }));
vi.mock('$lib/access/can.svelte', () => ({
  canAct: (module: string, action: string) => module === 'flows' && action === 'edit' && auth.edit,
}));
vi.mock('$lib/services/gateway.svelte', () => ({ sendRequest: auth.sendRequest }));
vi.mock('$lib/state/gateway', () => ({ conn: { connected: true } }));
vi.mock('posthog-js', () => ({ default: { capture: vi.fn() } }));
vi.mock('@sentry/sveltekit', () => ({ captureException: vi.fn() }));

const node: FlowNode = {
  id: 'prompt',
  type: 'promptBox',
  position: { x: 0, y: 0 },
  data: { label: 'Prompt', value: 'Saved message' },
};
const draft: FlowNode = { ...node, data: { label: 'Prompt', value: 'Local draft' } };
const draftKey = 'flow-editor:draft:fixture-flow';
const loadFixture = () =>
  Response.json({ flow: { name: 'Intake', nodes: [node], edges: [], updatedAt: 1 } });
const fetcher = vi.fn(async (_input: string, init?: RequestInit) =>
  init?.method === 'PUT'
    ? Response.json({ ok: true, updatedAt: 2, previousUpdatedAt: 1 })
    : loadFixture(),
);

beforeEach(() => {
  auth.edit = false;
  auth.data.activeOrgId = '';
  auth.sendRequest.mockClear();
  fetcher.mockClear();
  const storage = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  vi.stubGlobal('fetch', fetcher);
  flowEditorState.flowId = null;
  flowEditorState.historyOpen = false;
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('loads only the saved graph, permits viewing history, and refuses graph edits and writes', async () => {
  localStorage.setItem(draftKey, JSON.stringify({ nodes: [draft], edges: [], serverVersion: 1 }));
  await loadFlow('fixture-flow');
  const view = render(FlowActionIsland);

  expect(view.queryByRole('button', { name: 'Test Run' })).toBeNull();
  expect(view.queryByRole('button', { name: /save/i })).toBeNull();
  await fireEvent.click(view.getByRole('button', { name: 'Run history' }));
  expect(flowEditorState.historyOpen).toBe(true);

  setNodes([draft]);
  setEdges([
    {
      id: 'new-link',
      source: node.id,
      target: node.id,
      sourceHandle: 'out',
      targetHandle: 'in',
      type: 'flow',
    },
  ]);
  duplicateNode(node.id);
  updateNodeConfig(node.id, 'value', 'No');
  updateNodeData(node.id, { value: 'No' });
  deleteNode(node.id);
  markDirty();
  await saveFlow();
  await runFlow();

  expect(flowEditorState.nodes).toEqual([node]);
  expect(flowEditorState.edges).toEqual([]);
  expect(flowEditorState.isDirty).toBe(false);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(auth.sendRequest).not.toHaveBeenCalled();
  expect(JSON.parse(localStorage.getItem(draftKey) ?? '').nodes).toEqual([draft]);
});

it('keeps the real editor controls and manual save for edit-capable members', async () => {
  auth.edit = true;
  localStorage.setItem(draftKey, JSON.stringify({ nodes: [draft], edges: [], serverVersion: 1 }));
  await loadFlow('fixture-flow');
  const view = render(FlowActionIsland);

  expect(flowEditorState.nodes).toEqual([draft]);
  expect(view.getByRole('button', { name: 'Test Run' })).toBeTruthy();
  await fireEvent.click(view.getByRole('button', { name: 'Save changes' }));
  expect(fetcher).toHaveBeenNthCalledWith(
    2,
    '/api/flows/fixture-flow',
    expect.objectContaining({
      method: 'PUT',
      body: JSON.stringify({ name: 'Intake', nodes: [draft], edges: [], expectedUpdatedAt: 1 }),
    }),
  );
  await waitFor(() => expect(localStorage.getItem(draftKey)).toBeNull());
});

it('disables Test Run for an Off send node without invoking the browser gateway', async () => {
  auth.edit = true;
  await loadFlow('fixture-flow');
  setNodes([
    {
      id: 'fixture-send',
      type: 'channel',
      position: { x: 0, y: 0 },
      data: {
        channel: 'whatsapp',
        label: 'Synthetic send',
        destinations: [],
      },
    },
  ]);
  pluginNavState.off = ['whatsapp'];
  const view = render(FlowActionIsland);
  const testRun = view.getByRole('button', { name: 'Test Run' });
  expect(testRun.hasAttribute('disabled')).toBe(true);
  expect(view.getByText('This channel is off.')).toBeTruthy();
  await runFlow();
  expect(auth.sendRequest).not.toHaveBeenCalled();
  pluginNavState.off = [];
});

it('rechecks the current role before a queued autosave sends anything', async () => {
  vi.useFakeTimers();
  auth.edit = true;
  await loadFlow('fixture-flow');
  setNodes([draft]);
  auth.edit = false;
  await vi.advanceTimersByTimeAsync(2_100);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(JSON.parse(localStorage.getItem(draftKey) ?? '').nodes).toEqual([draft]);
});

it('puts late Test Run output under the original flow, not the newly loaded flow', async () => {
  auth.edit = true;
  let finish!: (value: unknown) => void;
  auth.sendRequest.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
  await loadFlow('flow-a');
  const run = runFlow();
  await loadFlow('flow-b');
  finish({ events: [{ kind: 'run-end', level: 'info', message: 'A finished' }] });
  await run;
  expect(
    fetcher.mock.calls.filter(([, init]) => init?.method === 'POST').map(([url]) => url),
  ).toEqual(['/api/flows/flow-a/runs']);
  expect(flowEditorState.consoleLogs).toEqual([]);
  expect(flowEditorState.consoleOpen).toBe(false);
});

it('resumes the original queued autosave after navigating back to the retained draft', async () => {
  vi.useFakeTimers();
  auth.edit = true;
  await loadFlow('flow-a');
  setNodes([draft]);
  await loadFlow('flow-b');
  await loadFlow('flow-a');
  await vi.advanceTimersByTimeAsync(2_100);
  expect(
    fetcher.mock.calls.filter(([, init]) => init?.method === 'PUT').map(([url]) => url),
  ).toEqual(['/api/flows/flow-a']);
  expect(flowEditorState.isDirty).toBe(false);
});

it('never clears a newer draft when the previous save acknowledges', async () => {
  vi.useFakeTimers();
  auth.edit = true;
  await loadFlow('fixture-flow');
  let finish!: (value: Response) => void;
  fetcher.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
  setNodes([draft]);
  const previous = saveFlow();
  setNodes([node]);
  finish(Response.json({ ok: true, updatedAt: 2, previousUpdatedAt: 1 }));
  await previous;
  expect(flowEditorState.isDirty).toBe(true);
  expect(JSON.parse(localStorage.getItem(draftKey) ?? '').nodes).toEqual([node]);
});

it('does not send A’s Test Run history through a newly active organization', async () => {
  auth.data.activeOrgId = 'alpha';
  auth.edit = true;
  let finish!: (value: unknown) => void;
  auth.sendRequest.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
  await loadFlow('flow-a');
  const run = runFlow();
  auth.data.activeOrgId = 'beta';
  await loadFlow('flow-b');
  finish({ events: [{ kind: 'run-end', level: 'info', message: 'A finished' }] });
  await run;
  expect(fetcher.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
  expect(flowEditorState.consoleLogs).toEqual([]);
});
