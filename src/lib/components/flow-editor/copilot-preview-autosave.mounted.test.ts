// @vitest-environment happy-dom
import { cleanup, render } from '@testing-library/svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import FlowActionIsland from './FlowActionIsland.svelte';
import {
  clearFlowProposalPreview,
  flowEditorState,
  loadFlow,
  markDirty,
  previewFlowProposal,
  saveFlow,
  setEdges,
  setNodes,
  type FlowEdge,
  type FlowNode,
} from '$lib/state/features/flow-editor.svelte';

const auth = vi.hoisted(() => ({ data: { activeOrgId: 'alpha', user: { id: 'editor' } } }));
vi.mock('$app/state', () => ({ page: { data: auth.data } }));
vi.mock('$lib/access/can.svelte', () => ({ canAct: () => true }));
vi.mock('$lib/services/gateway-rpc', () => ({ getClient: () => null }));
vi.mock('$lib/services/gateway.svelte', () => ({ sendRequest: vi.fn() }));
vi.mock('$lib/state/gateway', () => ({ conn: { connected: false } }));

const saved = { id: 'saved', position: { x: 0, y: 0 } } as FlowNode;
const proposed = { id: 'proposed', position: { x: 0, y: 0 } } as FlowNode;
type Row = { name: string; nodes: FlowNode[]; edges: FlowEdge[]; updatedAt: number };
let row: Row;
const puts: unknown[] = [];
const fetcher = vi.fn(async (_url: string, request?: RequestInit) => {
  if (request?.method !== 'PUT') return Response.json({ flow: row });
  const body = JSON.parse(String(request.body));
  puts.push(body);
  const previousUpdatedAt = row.updatedAt;
  row = { name: body.name, nodes: body.nodes, edges: body.edges, updatedAt: previousUpdatedAt + 1 };
  return Response.json({ ok: true, previousUpdatedAt, updatedAt: row.updatedAt });
});

function openPreview() {
  const backup = { nodes: [...flowEditorState.nodes], edges: [...flowEditorState.edges] };
  previewFlowProposal(row.updatedAt, [...backup.nodes, proposed], backup.edges);
  return backup;
}

beforeEach(() => {
  vi.useFakeTimers();
  const storage = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  row = { name: 'Intake', nodes: [saved], edges: [], updatedAt: 1 };
  puts.length = 0;
  fetcher.mockClear();
  vi.stubGlobal('fetch', fetcher);
});

afterEach(() => {
  cleanup();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('does not autosave a Copilot proposal that is only being previewed', async () => {
  await loadFlow('flow-a');
  openPreview();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(puts).toEqual([]);
  expect(row.nodes).toEqual([saved]);
});

it('does not autosave a pending edit as part of a preview opened before the timer fired', async () => {
  await loadFlow('flow-a');
  flowEditorState.flowName = 'Renamed';
  setNodes([...flowEditorState.nodes]);
  openPreview();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(puts).toEqual([]);
});

it('autosaves the restored graph, not the proposal, after the preview is rejected', async () => {
  await loadFlow('flow-a');
  const backup = openPreview();
  clearFlowProposalPreview();
  setNodes(backup.nodes);
  setEdges(backup.edges);
  await vi.advanceTimersByTimeAsync(2_100);
  expect(row.nodes).toEqual([saved]);
  expect(puts).toHaveLength(1);
});

it('keeps an unresolved preview from a left view as a recovery copy instead of saving it', async () => {
  await loadFlow('flow-a');
  openPreview();
  await loadFlow('flow-a');
  await vi.advanceTimersByTimeAsync(10_000);
  expect(puts).toEqual([]);
  expect(flowEditorState).toMatchObject({ nodes: [saved], draftConflict: true });
});

it('keeps the clean pre-preview edit as a recovery copy when the editor leaves mid-preview', async () => {
  await loadFlow('flow-a');
  flowEditorState.flowName = 'Renamed';
  markDirty();
  openPreview();
  await loadFlow('flow-a');
  const recovery = JSON.parse(
    localStorage.getItem('flow-editor:draft:v2:["editor","alpha","flow-a"]:recovery') ?? '[]',
  ).map((raw: string) => JSON.parse(raw));
  expect(recovery).toContainEqual(expect.objectContaining({ name: 'Renamed', nodes: [saved] }));
  expect(flowEditorState.draftConflict).toBe(true);
  expect(puts).toEqual([]);
});

it('refuses an explicit Save while a preview is open and says why', async () => {
  await loadFlow('flow-a');
  openPreview();
  flowEditorState.previewDiff = { nodes: { proposed: 'added' }, edges: {} };
  await saveFlow();
  expect(puts).toEqual([]);
  const island = render(FlowActionIsland);
  const save = island.getByRole('button', { name: /apply or reject/i });
  expect((save as HTMLButtonElement).disabled).toBe(true);
});
