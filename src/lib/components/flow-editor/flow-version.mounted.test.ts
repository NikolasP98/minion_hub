// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  captureFlowScope,
  captureFlowWriteAcknowledgement,
  flowEditorState,
  loadFlow,
  markDirty,
  saveFlow,
} from '$lib/state/features/flow-editor.svelte';

const auth = vi.hoisted(() => ({
  edit: true,
  data: { activeOrgId: 'alpha', user: { id: 'editor' } },
}));
vi.mock('$app/state', () => ({ page: { data: auth.data } }));
vi.mock('$lib/access/can.svelte', () => ({ canAct: () => auth.edit }));
vi.mock('$lib/services/gateway-rpc', () => ({ getClient: () => null }));
vi.mock('$lib/services/gateway.svelte', () => ({ sendRequest: vi.fn() }));
vi.mock('$lib/state/gateway', () => ({ conn: { connected: false } }));

type Row = { name: string; nodes: unknown[]; edges: unknown[]; updatedAt: number };
const row = (name: string, updatedAt: number): Row => ({ name, nodes: [], edges: [], updatedAt });
const key = 'flow-editor:draft:v2:["editor","alpha","flow-a"]';
let rows: Record<string, Row>;
let nextAck: Promise<void> | undefined;
const fetcher = vi.fn(async (url: string, request?: RequestInit) => {
  const id = url.endsWith('flow-a') ? 'a' : 'b';
  const ref = `${auth.data.activeOrgId}/${id}`;
  const existing = rows[ref]!;
  if (request?.method !== 'PUT') return Response.json({ flow: existing });
  expect(new Headers(request.headers).get('x-hub-flow-org')).toBe(auth.data.activeOrgId);
  const { name, nodes, edges, expectedUpdatedAt } = JSON.parse(String(request.body));
  if (expectedUpdatedAt !== existing.updatedAt) {
    return Response.json({ code: 'flow_version_conflict' }, { status: 409 });
  }
  const updatedAt = existing.updatedAt + 1;
  rows[ref] = { name, nodes, edges, updatedAt };
  if (nextAck) await nextAck;
  return Response.json({ ok: true, previousUpdatedAt: existing.updatedAt, updatedAt });
});

function rename(name: string) {
  flowEditorState.flowName = name;
  markDirty();
}

function delayAcknowledgement() {
  const { promise, resolve } = Promise.withResolvers<void>();
  nextAck = promise;
  return resolve;
}

beforeEach(() => {
  vi.useFakeTimers();
  const storage = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  fetcher.mockClear();
  rows = { 'alpha/a': row('First', 1), 'alpha/b': row('Other', 7), 'beta/a': row('Beta', 33) };
  nextAck = undefined;
  auth.data.activeOrgId = 'alpha';
  auth.edit = true;
  vi.stubGlobal('fetch', fetcher);
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('saves Second, resumes Third after navigating away, and persists the second numeric version', async () => {
  await loadFlow('flow-a');
  rename('Second');
  await saveFlow();
  expect(rows['alpha/a']).toMatchObject({ name: 'Second', updatedAt: 2 });
  rename('Third');
  await loadFlow('flow-b');
  await loadFlow('flow-a');
  expect(flowEditorState).toMatchObject({ flowName: 'Third', draftConflict: false });
  await vi.advanceTimersByTimeAsync(2_100);
  expect(rows['alpha/a']).toMatchObject({ name: 'Third', updatedAt: 3 });
  expect(localStorage.getItem(key)).toBeNull();
});

it('advances a newer draft while returning to A before the old acknowledgement arrives', async () => {
  await loadFlow('flow-a');
  rename('Second');
  const release = delayAcknowledgement();
  const previous = saveFlow();
  rename('Third');
  await loadFlow('flow-b');
  expect(flowEditorState.flowName).toBe('Other');
  const back = loadFlow('flow-a');
  release();
  await Promise.all([previous, back]);
  expect(flowEditorState).toMatchObject({ flowName: 'Third', draftConflict: false, isDirty: true });
  expect(JSON.parse(localStorage.getItem(key) ?? '')).toMatchObject({
    name: 'Third',
    serverVersion: 2,
  });
  await vi.advanceTimersByTimeAsync(2_100);
  expect(rows['alpha/a']).toMatchObject({ name: 'Third', updatedAt: 3 });
});

it('keeps an old-org acknowledgement out of the visible same-ID flow after an org switch', async () => {
  await loadFlow('flow-a');
  rename('Second');
  const release = delayAcknowledgement();
  const previous = saveFlow();
  rename('Third');
  auth.data.activeOrgId = 'beta';
  await loadFlow('flow-a');
  release();
  await previous;
  expect(flowEditorState).toMatchObject({ flowName: 'Beta', isDirty: false, isSaving: false });
  expect(rows['beta/a']).toEqual(row('Beta', 33));
  auth.data.activeOrgId = 'alpha';
  await loadFlow('flow-a');
  expect(flowEditorState.flowName).toBe('Third');
});

it('does not disclose or autosave the newer draft after losing the edit role during a save', async () => {
  await loadFlow('flow-a');
  rename('Second');
  const release = delayAcknowledgement();
  const previous = saveFlow();
  rename('Third');
  auth.edit = false;
  await loadFlow('flow-a');
  release();
  await previous;
  await vi.advanceTimersByTimeAsync(2_100);
  expect(flowEditorState).toMatchObject({
    flowName: 'Second',
    draftConflict: false,
    isDirty: false,
  });
  expect(rows['alpha/a']).toMatchObject({ name: 'Second', updatedAt: 2 });
  expect(JSON.parse(localStorage.getItem(key) ?? '')).toMatchObject({
    name: 'Third',
    serverVersion: 2,
  });
  auth.edit = true;
  await loadFlow('flow-a');
  expect(flowEditorState.flowName).toBe('Third');
});

it('leaves a competing save on the server and keeps the withheld draft when a fresh edit begins', async () => {
  await loadFlow('flow-a');
  rename('My draft');
  rows['alpha/a'] = row('Someone else saved', 2);
  await saveFlow();
  expect(rows['alpha/a']).toEqual(row('Someone else saved', 2));
  expect(flowEditorState.draftConflict).toBe(true);
  await loadFlow('flow-a');
  expect(flowEditorState).toMatchObject({ flowName: 'Someone else saved', draftConflict: true });
  const kept = localStorage.getItem(key);
  rename('Fresh edit against the saved version');
  expect(JSON.parse(localStorage.getItem(`${key}:recovery`) ?? '')).toEqual([kept]);
  await saveFlow();
  expect(rows['alpha/a'].name).toBe('Fresh edit against the saved version');
  expect(flowEditorState.draftConflict).toBe(true);
});

it('advances an exactly resumed draft after its own acknowledged detail-side PUT', async () => {
  await loadFlow('flow-a');
  rename('Third');
  await loadFlow('flow-a');
  const scope = captureFlowScope();
  if (!scope) throw new Error('Expected a visible flow');
  const acknowledge = captureFlowWriteAcknowledgement(scope);
  rows['alpha/a'] = row('First', 2); // The accepted activation only changed the server version.
  acknowledge({ updatedAt: 2, previousUpdatedAt: 1 });
  await loadFlow('flow-a');
  expect(flowEditorState).toMatchObject({ flowName: 'Third', draftConflict: false });
  await vi.advanceTimersByTimeAsync(2_100);
  expect(rows['alpha/a']).toMatchObject({ name: 'Third', updatedAt: 3 });
});
