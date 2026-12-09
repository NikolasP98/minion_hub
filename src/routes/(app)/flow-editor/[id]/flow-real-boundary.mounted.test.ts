// @vitest-environment happy-dom
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/svelte';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { isHttpError } from '@sveltejs/kit';
import Editor from './+page.svelte';
import FlowActionIsland from '$lib/components/flow-editor/FlowActionIsland.svelte';
import { POST as propose } from '../../../api/flows/[id]/copilot/+server';
import { GET, PUT } from '../../../api/flows/[id]/+server';
import {
  downloadFlowDrafts,
  flowEditorState,
  loadFlow,
  markDirty,
  saveFlow,
  type FlowNode,
} from '$lib/state/features/flow-editor.svelte';

const auth = vi.hoisted(() => ({
  edit: true,
  model: vi.fn<(system: string) => Promise<void>>(),
  page: { params: { id: 'flow-a' }, data: { activeOrgId: 'alpha', user: { id: 'alice' } } },
}));
vi.mock('ai', () => ({
  generateText: async ({
    system,
    tools,
  }: {
    system: string;
    tools: { addNode: { execute: (input: { type: string; label: string }) => Promise<unknown> } };
  }) => {
    await auth.model(system);
    await tools.addNode.execute({ type: 'promptBox', label: 'Copilot proposed' });
    return { text: 'Proposal ready' };
  },
  tool: (def: unknown) => def,
  stepCountIs: () => ({}),
}));
vi.mock('$server/llm', () => ({ getOpenRouterModel: () => ({}) }));
vi.mock('$env/dynamic/private', () => ({ env: { OPENROUTER_API_KEY: 'fixture' } }));
vi.mock('$server/services/entitlements.service', () => ({ requireFeature: vi.fn() }));
vi.mock('$server/auth/core-ctx', () => ({
  requireCoreCtx: async (locals: { tenantId: string }) => ({ tenantId: locals.tenantId }),
}));
vi.mock('$server/db/pg-client', () => ({ getCoreDb: () => db }));
vi.mock('$app/state', () => ({ page: auth.page }));
vi.mock('$lib/access/can.svelte', () => ({ canAct: () => auth.edit }));
vi.mock('$lib/access/premium', () => ({
  hasFeature: () => true,
  isPremiumRequired: () => false,
}));
vi.mock('$lib/nav/back-nav.svelte', () => ({
  createBackNav: () => ({ go: () => {}, label: 'Back' }),
}));
vi.mock('$lib/services/gateway.svelte', () => ({ sendRequest: vi.fn() }));
vi.mock('$lib/services/gateway-rpc', () => ({ getClient: () => null }));
vi.mock('$lib/state/gateway', () => ({ conn: { connected: false } }));
vi.mock('$lib/components/flow-editor/FlowCanvas.svelte', () => ({ default: () => {} }));
vi.mock('$lib/components/flow-editor/FlowSidebar.svelte', () => ({ default: () => {} }));
vi.mock('$lib/components/chat/ChatMessage.svelte', () => ({ default: () => {} }));
vi.mock('posthog-js', () => ({ default: { capture: vi.fn() } }));
vi.mock('@sentry/sveltekit', () => ({ captureException: vi.fn() }));
vi.mock('$server/auth/authorize', () => ({
  requireAuth: (locals: { user: { id: string } }) => locals.user,
}));
vi.mock('$server/auth/flows-ctx', () => ({
  getFlowsCtx: async (locals: { tenantId: string }) => ({ tenantId: locals.tenantId }),
}));
vi.mock('@minion-stack/cache', () => ({
  invalidateTags: vi.fn(),
  tags: { tenantDomain: vi.fn() },
  configureCache: vi.fn(),
  createBackend: vi.fn(),
}));
let pg: PGlite;
let db: ReturnType<typeof drizzle>;
vi.mock('$server/db/with-org-core', () => ({
  withOrgCore: (_: unknown, fn: Parameters<typeof db.transaction>[0]) => db.transaction(fn),
}));

const scope = auth.page.data;
const durableKey = 'flow-editor:draft:v2:["alice","alpha","flow-a"]';
const graphNode = (id: string): FlowNode => ({
  id,
  type: 'promptBox',
  position: { x: 0, y: 0 },
  data: { label: id, value: id },
});
let ack: { reached: () => void; gate: Promise<void>; read: () => void } | undefined;
let received: Array<{ expectedUpdatedAt?: number; nodes?: unknown[]; edges?: unknown[] }>;
let statuses: number[];

async function flowRequest(id: string, body?: object, org = 'alpha') {
  const url = new URL(`https://fixture.invalid/api/flows/${id}`);
  return route(url, body ? { method: 'PUT', body: JSON.stringify(body) } : undefined, org);
}

async function route(url: URL, init: RequestInit | undefined, org: string) {
  const params = { id: url.pathname.split('/')[3]! };
  const event = {
    locals: { tenantId: org, user: { id: scope.user.id, role: 'member' } },
    params,
    request: new Request(url, init),
    url,
  };
  try {
    if (url.pathname.endsWith('/copilot')) {
      return await propose(event as unknown as Parameters<typeof propose>[0]);
    }
    return await (init?.method === 'PUT' ? PUT : GET)(
      event as unknown as Parameters<typeof PUT>[0],
    );
  } catch (error) {
    if (!isHttpError(error)) throw error;
    return Response.json(error.body, { status: error.status });
  }
}

function rename(value: string) {
  flowEditorState.flowName = value;
  markDirty();
}

function holdNextAck() {
  const done = Promise.withResolvers<void>();
  const wait = Promise.withResolvers<void>();
  const read = Promise.withResolvers<void>();
  ack = { reached: done.resolve, gate: wait.promise, read: read.resolve };
  return { committed: done.promise, release: wait.resolve, received: read.promise };
}

async function readback(id = 'flow-a') {
  const { rows } = await pg.query<{
    name: string;
    updated_at: number;
    nodes: string;
    edges: string;
  }>('select name, updated_at, nodes, edges from flows where id = $1', [id]);
  return rows[0];
}

beforeAll(async () => {
  pg = new PGlite();
  db = drizzle(pg);
  await pg.exec(`
    CREATE TABLE flows (
      id text PRIMARY KEY, name text NOT NULL, nodes text NOT NULL DEFAULT '[]',
      edges text NOT NULL DEFAULT '[]', user_id text, tenant_id text, created_at bigint NOT NULL,
      updated_at bigint NOT NULL, active boolean NOT NULL DEFAULT false, config text NOT NULL DEFAULT '{}',
      group_id text
    );
  `);
});

beforeEach(async () => {
  await pg.exec(`
    truncate flows;
    insert into flows(id,name,tenant_id,user_id,created_at,updated_at)
      values ('flow-a','First','alpha','alice',1,1),('flow-b','Other','alpha','alice',10,10);
  `);
  scope.activeOrgId = 'alpha';
  scope.user.id = 'alice';
  auth.page.params.id = 'flow-a';
  auth.edit = true;
  received = [];
  statuses = [];
  auth.model.mockReset();
  ack = undefined;
  const storage = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init?: RequestInit) => {
      const url = new URL(input, 'https://fixture.invalid');
      if (scope.activeOrgId === 'beta' && url.pathname === '/api/flows/flow-a' && !init?.method)
        return Response.json({ flow: { name: 'Beta A', nodes: [], edges: [], updatedAt: 99 } });
      if (init?.method !== 'PUT') return route(url, init, scope.activeOrgId);
      const body = JSON.parse(String(init.body));
      received.push(body);
      const pending = ack;
      ack = undefined;
      const response = await route(url, init, scope.activeOrgId);
      statuses.push(response.status);
      pending?.reached();
      if (pending) {
        await pending.gate;
        const read = response.json.bind(response);
        response.json = async () => {
          const body: unknown = await read();
          pending.read();
          return body;
        };
      }
      return response;
    }),
  );
});

afterEach(async () => {
  cleanup();
  vi.useRealTimers();
  await loadFlow('flow-a', AbortSignal.abort());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
afterAll(async () => pg.close());

it('composes client writes with actual SQL: save Second, rename Third, B, A, save Third', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(2);
  await loadFlow('flow-a');
  rename('Second');
  await saveFlow();
  expect(await readback()).toMatchObject({ name: 'Second', updated_at: 2 });
  rename('Third');
  await loadFlow('flow-b');
  await loadFlow('flow-a');
  expect(flowEditorState).toMatchObject({ flowName: 'Third', draftConflict: false });
  await saveFlow();
  expect(received.map((body) => body.expectedUpdatedAt)).toEqual([1, 2]);
  expect(await readback()).toMatchObject({ name: 'Third', updated_at: 3 });
  expect(localStorage.getItem(durableKey)).toBeNull();
});

it('repairs only the originating newer draft through a late same-ID org and actor switch', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(2);
  await loadFlow('flow-a');
  const { committed, release } = holdNextAck();
  rename('Second');
  const old = saveFlow();
  await committed;
  rename('Third');
  scope.activeOrgId = 'beta';
  scope.user.id = 'bob';
  await loadFlow('flow-a');
  expect(flowEditorState.flowName).toBe('Beta A');
  release();
  await old;
  expect(flowEditorState).toMatchObject({ flowName: 'Beta A', isDirty: false });
  scope.activeOrgId = 'alpha';
  await loadFlow('flow-a');
  expect(flowEditorState).toMatchObject({ flowName: 'Second', isDirty: false });
  scope.user.id = 'alice';
  await loadFlow('flow-a');
  expect(flowEditorState).toMatchObject({ flowName: 'Third', isDirty: true });
  await saveFlow();
  expect(await readback()).toMatchObject({ name: 'Third', updated_at: 3 });
});

it('keeps a real competing commit, downloads the held draft for its actor, never for a viewer', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(2);
  await loadFlow('flow-a');
  rename('Local only');
  const external = await flowRequest('flow-a', {
    name: 'Other editor committed',
    expectedUpdatedAt: 1,
  });
  expect(external.status).toBe(200);
  await saveFlow();
  expect(flowEditorState.draftConflict).toBe(true);
  await loadFlow('flow-a');
  expect(flowEditorState).toMatchObject({
    flowName: 'Other editor committed',
    draftConflict: true,
  });
  const makeBlob = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:fixture');
  vi.spyOn(window.HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  downloadFlowDrafts();
  expect(makeBlob).toHaveBeenCalledTimes(1);
  const blob = makeBlob.mock.calls[0]?.[0] as Blob;
  expect(JSON.parse(await blob.text())).toMatchObject({
    flowId: 'flow-a',
    drafts: [{ name: 'Local only', serverVersion: 1 }],
  });
  scope.user.id = 'bob';
  await loadFlow('flow-a');
  downloadFlowDrafts();
  expect(makeBlob).toHaveBeenCalledTimes(1);
  scope.user.id = 'alice';
  auth.edit = false;
  await loadFlow('flow-a');
  rename('Viewer cannot write');
  await saveFlow();
  downloadFlowDrafts();
  expect(makeBlob).toHaveBeenCalledTimes(1);
  expect(received.map((body) => body.expectedUpdatedAt)).toEqual([1]);
  expect(await readback()).toMatchObject({ name: 'Other editor committed', updated_at: 2 });
  expect(localStorage.getItem(durableKey)).toContain('Local only');
});

async function sendProposal(container: HTMLElement) {
  const panel = within(
    await within(container).findByRole('complementary', { name: 'Flow copilot' }),
  );
  await fireEvent.input(panel.getByRole('textbox'), { target: { value: 'Change this graph' } });
  await fireEvent.click(panel.getByRole('button', { name: 'Send' }));
  return panel;
}

it('refuses explicit Apply before its preview timer and restores the competing row with a scoped proposal download', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(2);
  const ui = render(Editor);
  const panel = await sendProposal(ui.container);
  const apply = await panel.findByRole('button', { name: 'Apply changes' });
  const external = await flowRequest('flow-a', {
    nodes: [graphNode('external')],
    expectedUpdatedAt: 1,
  });
  expect(external.status).toBe(200);
  const committed = await readback();
  expect(committed?.nodes).toContain('external');
  expect(received).toEqual([]);
  await fireEvent.click(apply);
  const download = await ui.findByRole('button', { name: 'Download local drafts' });
  expect(received).toEqual([expect.objectContaining({ expectedUpdatedAt: 1 })]);
  expect(statuses).toEqual([409]);
  expect(await readback()).toEqual(committed);
  expect(flowEditorState.nodes.map((node) => node.id)).toEqual(['external']);

  const makeBlob = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:fixture');
  vi.spyOn(window.HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  await fireEvent.click(download);
  const blob = makeBlob.mock.calls[0]?.[0];
  expect(JSON.parse(await (blob as Blob).text())).toMatchObject({
    flowId: 'flow-a',
    drafts: [{ nodes: [{ data: { label: 'Copilot proposed' } }], edges: [], serverVersion: 1 }],
  });
  scope.user.id = 'bob';
  await loadFlow('flow-a');
  downloadFlowDrafts();
  scope.user.id = 'alice';
  auth.edit = false;
  await loadFlow('flow-a');
  downloadFlowDrafts();
  expect(makeBlob).toHaveBeenCalledTimes(1);
  expect(await readback()).toEqual(committed);
});

it('commits only one valid Apply and uses its new row for the next graph save', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(2);
  const ui = render(Editor);
  const panel = await sendProposal(ui.container);
  const apply = await panel.findByRole('button', { name: 'Apply changes' });
  await fireEvent.click(apply);
  await waitFor(() => expect(flowEditorState).toMatchObject({ isDirty: false, previewDiff: null }));
  expect(await readback()).toMatchObject({
    updated_at: 2,
    nodes: expect.stringContaining('Copilot proposed'),
  });
  expect(statuses).toEqual([200]);
  expect(received[0]).toMatchObject({ expectedUpdatedAt: 1, edges: [] });
  expect(received[0]).not.toHaveProperty('name');
  expect(localStorage.getItem(durableKey)).toBeNull();
  expect(localStorage.getItem(durableKey + ':recovery')).toBeNull();
  rename('After Apply');
  await saveFlow();
  expect(received.map((body) => body.expectedUpdatedAt)).toEqual([1, 2]);
  expect(await readback()).toMatchObject({ name: 'After Apply', updated_at: 3 });
});

it('keeps a Copilot preview out of both local drafts and server saves until Apply', async () => {
  const modeled = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  auth.model.mockImplementationOnce(async () => {
    modeled.resolve();
    await release.promise;
  });
  const ui = render(Editor);
  const panel = await sendProposal(ui.container);
  await modeled.promise;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  release.resolve();
  for (let spin = 0; spin < 40 && !panel.queryByRole('button', { name: 'Apply changes' }); spin++)
    await new Promise((resolve) => setImmediate(resolve));
  expect(panel.getByRole('button', { name: 'Apply changes' })).toBeTruthy();
  expect(flowEditorState.previewDiff).not.toBeNull();
  expect(flowEditorState.isDirty).toBe(false);
  expect(localStorage.getItem(durableKey)).toBeNull();
  await saveFlow();
  await vi.advanceTimersByTimeAsync(2500);
  expect(received).toEqual([]);
  expect(await readback()).toMatchObject({ updated_at: 1, nodes: JSON.stringify([]) });
});

it('keeps a pre-upgrade mixed preview draft downloadable but never autosaves it', async () => {
  localStorage.setItem(
    durableKey,
    JSON.stringify({
      name: 'Old mixed draft',
      nodes: [graphNode('unaccepted')],
      edges: [],
      serverVersion: 1,
      previewRevision: 42,
    }),
  );
  await loadFlow('flow-a');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  await vi.advanceTimersByTimeAsync(2500);
  await saveFlow();
  expect(flowEditorState).toMatchObject({ flowName: 'First', draftConflict: true, isDirty: false });
  expect(localStorage.getItem(durableKey)).toContain('unaccepted');
  expect(received).toEqual([]);
});

it.each(['Apply', 'manual Save', 'autosave'])(
  '%s cannot relabel a proposal from row 1 with a newer loaded editor version',
  async (mode) => {
    vi.spyOn(Date, 'now').mockReturnValue(2);
    const modeled = Promise.withResolvers<string>();
    const release = Promise.withResolvers<void>();
    auth.model.mockImplementationOnce(async (system) => {
      modeled.resolve(system);
      await release.promise;
    });
    const ui = render(Editor);
    const panel = await sendProposal(ui.container);
    expect(await modeled.promise).not.toContain('external');
    flowEditorState.nodes = [graphNode('external')];
    markDirty();
    await saveFlow();
    expect(await readback()).toMatchObject({
      updated_at: 2,
      nodes: expect.stringContaining('external'),
    });
    if (mode === 'autosave') vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    release.resolve();
    // Let the real route finish its model response; no browser time elapses with fake timers.
    for (
      let spin = 0;
      spin < 30 && !panel.queryByRole('button', { name: 'Apply changes' });
      spin += 1
    ) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    const apply = panel.getByRole('button', { name: 'Apply changes' });
    if (mode === 'Apply') {
      await fireEvent.click(apply);
      await waitFor(() => expect(statuses).toEqual([200, 409]));
      expect(received.map((body) => body.expectedUpdatedAt)).toEqual([1, 1]);
    } else {
      if (mode === 'manual Save') {
        const actions = render(FlowActionIsland);
        const save = actions.getByRole('button', {
          name: 'All changes saved',
        }) as HTMLButtonElement;
        expect(save.disabled).toBe(true);
        await fireEvent.click(save);
      }
      if (mode === 'autosave') await vi.advanceTimersByTimeAsync(2000);
      expect(received.map((body) => body.expectedUpdatedAt)).toEqual([1]);
      expect(statuses).toEqual([200]);
    }
    expect(await readback()).toMatchObject({
      updated_at: 2,
      nodes: expect.stringContaining('external'),
    });
  },
);

it('cannot save an older canvas overlay under a Copilot revision newer than the editor', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(2);
  await pg.query('update flows set nodes = $1 where id = $2', [
    JSON.stringify([graphNode('removed-canvas-node')]),
    'flow-a',
  ]);
  const ui = render(Editor);
  await ui.findByRole('complementary', { name: 'Flow copilot' });
  expect(
    (
      await flowRequest('flow-a', {
        name: 'External title',
        nodes: [graphNode('external')],
        expectedUpdatedAt: 1,
      })
    ).status,
  ).toBe(200);
  const panel = await sendProposal(ui.container);
  const apply = await panel.findByRole('button', { name: 'Apply changes' });
  expect(flowEditorState.previewGraph?.nodes.map((node) => node.id)).toContain(
    'removed-canvas-node',
  );

  await saveFlow();
  expect(await readback()).toMatchObject({
    updated_at: 2,
    nodes: JSON.stringify([graphNode('external')]),
  });
  expect(received).toEqual([]);
  expect(statuses).toEqual([]);

  // Only explicit Apply sends the exact proposed graph derived from row 2.
  await fireEvent.click(apply);
  await waitFor(() => expect(flowEditorState.previewDiff).toBeNull());
  expect(received.map((body) => body.expectedUpdatedAt)).toEqual([2]);
  expect(statuses).toEqual([200]);
  const row = await readback();
  expect(row).toMatchObject({ updated_at: 3, nodes: expect.stringContaining('Copilot proposed') });
  expect(row?.nodes).toContain('external');
  expect(row?.nodes).not.toContain('removed-canvas-node');
  expect(flowEditorState.flowName).toBe('External title');
  expect(flowEditorState.draftConflict).toBe(false);
});

it.each(['actor and org switch', 'role loss'])(
  'late Apply response does not adopt its graph after %s',
  async (change) => {
    vi.spyOn(Date, 'now').mockReturnValue(2);
    const ui = render(Editor);
    const panel = await sendProposal(ui.container);
    const apply = await panel.findByRole('button', { name: 'Apply changes' });
    const attempt = holdNextAck();
    await fireEvent.click(apply);
    await attempt.committed;
    if (change === 'actor and org switch') {
      scope.user.id = 'bob';
      scope.activeOrgId = 'beta';
    } else {
      auth.edit = false;
    }
    // Open the new view before releasing the committed response.
    await loadFlow(change === 'role loss' ? 'flow-b' : 'flow-a');
    attempt.release();
    await waitFor(() => expect(localStorage.getItem(durableKey)).toBeNull());
    expect(flowEditorState).toMatchObject({
      flowName: change === 'role loss' ? 'Other' : 'Beta A',
      nodes: [],
      draftConflict: false,
      isDirty: false,
    });
    expect(await readback()).toMatchObject({
      updated_at: 2,
      nodes: expect.stringContaining('Copilot proposed'),
    });
    expect(received).toHaveLength(1);
  },
);

it('discards a late model response from another view before it can publish proposal controls', async () => {
  const modeled = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  auth.model.mockImplementationOnce(async () => {
    modeled.resolve();
    await release.promise;
  });
  const ui = render(Editor);
  const panel = await sendProposal(ui.container);
  await modeled.promise;
  scope.user.id = 'bob';
  scope.activeOrgId = 'beta';
  await loadFlow('flow-a');
  release.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  expect(panel.queryByRole('button', { name: 'Apply changes' })).toBeNull();
  expect(flowEditorState.nodes).toEqual([]);
  expect(received).toEqual([]);
});

it('does not dispatch a proposal after edit permission is lost', async () => {
  const ui = render(Editor);
  const panel = await sendProposal(ui.container);
  const apply = await panel.findByRole('button', { name: 'Apply changes' });
  auth.edit = false;
  await fireEvent.click(apply);
  expect(received).toEqual([]);
  expect(await readback()).toMatchObject({ nodes: '[]', updated_at: 1 });
});

it('withholds a missing-revision draft from both current editor save paths', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ flow: { name: 'Unversioned', nodes: [], edges: [] } })),
  );
  await loadFlow('flow-a');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  rename('Only local');
  await vi.advanceTimersByTimeAsync(2000);
  await saveFlow();
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(flowEditorState.draftConflict).toBe(true);
  expect(localStorage.getItem(durableKey)).toContain('Only local');
});

// Independent additions. Append to the exact candidate mounted fixture in a disposable checkout.
it('preserves the exact rejected proposal visibly when localStorage cannot write', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(2);
  const ui = render(Editor);
  const panel = await sendProposal(ui.container);
  const apply = await panel.findByRole('button', { name: 'Apply changes' });
  expect(
    (
      await flowRequest('flow-a', {
        nodes: [graphNode('external')],
        expectedUpdatedAt: 1,
      })
    ).status,
  ).toBe(200);
  const rival = await readback();
  vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
    throw new DOMException('fixture full storage', 'QuotaExceededError');
  });
  await fireEvent.click(apply);
  await waitFor(() => expect(statuses).toEqual([409]));
  await waitFor(() => expect((apply as HTMLButtonElement).disabled).toBe(false));
  expect(panel.getByRole('button', { name: 'Apply changes' })).toBe(apply);
  expect(
    flowEditorState.previewGraph?.nodes.some((node) => node.data.label === 'Copilot proposed'),
  ).toBe(true);
  expect(ui.queryByRole('button', { name: 'Download local drafts' })).toBeNull();
  expect(await readback()).toEqual(rival);
});

it('does not discard a newer local edit when valid Apply acknowledges and storage cannot write it', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(2);
  const ui = render(Editor);
  const panel = await sendProposal(ui.container);
  const apply = await panel.findByRole('button', { name: 'Apply changes' });
  const response = holdNextAck();
  try {
    await fireEvent.click(apply);
    await response.committed;
    expect(statuses).toEqual([200]);
    vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
      throw new DOMException('fixture full storage', 'QuotaExceededError');
    });
    const name = ui.getByRole('textbox', { name: 'Flow name' });
    await fireEvent.input(name, { target: { value: 'Local edit made while Apply was in flight' } });
    flowEditorState.nodes = [...flowEditorState.nodes, graphNode('late-local-node')];
    markDirty();
    expect(flowEditorState.isDirty).toBe(true);
    expect(flowEditorState.nodes.some((node) => node.id === 'late-local-node')).toBe(true);
  } finally {
    response.release();
  }
  await waitFor(() => expect(panel.queryByRole('button', { name: 'Apply changes' })).toBeNull());
  expect(flowEditorState).toMatchObject({
    flowName: 'Local edit made while Apply was in flight',
    isDirty: true,
    graphWriteHeld: true,
  });
  expect(flowEditorState.nodes.map((node) => node.id)).toContain('late-local-node');
  expect(localStorage.getItem(durableKey + ':recovery')).toBeNull();
  expect(ui.getByText(/only available in this tab/)).toBeTruthy();
  expect((panel.getByRole('textbox') as HTMLTextAreaElement).disabled).toBe(true);
  const actions = render(FlowActionIsland);
  expect(
    (actions.getByRole('button', { name: 'Save changes' }) as HTMLButtonElement).disabled,
  ).toBe(true);

  const made = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:fixture');
  vi.spyOn(window.HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  await fireEvent.click(ui.getByRole('button', { name: 'Download local drafts' }));
  const blob = made.mock.calls[0]?.[0] as Blob;
  expect(JSON.parse(await blob.text())).toMatchObject({
    flowId: 'flow-a',
    drafts: expect.arrayContaining([
      expect.objectContaining({
        name: 'Local edit made while Apply was in flight',
        nodes: expect.arrayContaining([expect.objectContaining({ id: 'late-local-node' })]),
        serverVersion: 1,
      }),
    ]),
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const name = ui.getByRole('textbox', { name: 'Flow name' });
  await fireEvent.input(name, { target: { value: 'Further held edit' } });
  await vi.advanceTimersByTimeAsync(2500);
  await saveFlow();
  expect(statuses).toEqual([200]);
  expect(await readback()).toMatchObject({
    name: 'First',
    updated_at: 2,
    nodes: expect.stringContaining('Copilot proposed'),
  });
  expect((await readback())?.nodes).not.toContain('late-local-node');

  scope.user.id = 'bob';
  await loadFlow('flow-a');
  downloadFlowDrafts();
  scope.user.id = 'alice';
  auth.edit = false;
  await loadFlow('flow-a');
  downloadFlowDrafts();
  expect(made).toHaveBeenCalledTimes(1);

  auth.edit = true;
  await loadFlow('flow-a');
  expect(flowEditorState).toMatchObject({
    flowName: 'First',
    draftInMemory: true,
    isDirty: false,
    graphWriteHeld: false,
  });
  downloadFlowDrafts();
  expect(made).toHaveBeenCalledTimes(2);
  const reopened = JSON.parse(await (made.mock.calls[1]?.[0] as Blob).text());
  expect(reopened.drafts).toContainEqual(expect.objectContaining({ name: 'Further held edit' }));
});

it.each(['manual', 'autosave'] as const)(
  'advances %s Save for the editor’s real edits while keeping the proposal revision unchanged',
  async (mode) => {
    vi.spyOn(Date, 'now').mockReturnValue(2);
    const ui = render(Editor);
    const panel = await sendProposal(ui.container);
    await panel.findByRole('button', { name: 'Apply changes' });
    const actions = render(FlowActionIsland);
    const save = () => fireEvent.click(actions.getByRole('button', { name: 'Save changes' }));
    await fireEvent.input(ui.getByRole('textbox', { name: 'Flow name' }), {
      target: { value: 'First real edit' },
    });
    const first = holdNextAck();
    await save();
    await first.committed;
    first.release();
    await waitFor(() => expect(flowEditorState.isSaving).toBe(false));
    expect(statuses).toEqual([200]);
    expect(await readback()).toMatchObject({ name: 'First real edit', updated_at: 2, nodes: '[]' });
    expect(localStorage.getItem(durableKey)).toBeNull();

    if (mode === 'autosave') vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const name = ui.getByRole('textbox', { name: 'Flow name' });
    await fireEvent.input(name, { target: { value: 'Next edit in the same view' } });
    const second = holdNextAck();
    if (mode === 'manual') await save();
    else {
      await vi.advanceTimersByTimeAsync(1999);
      expect(statuses).toEqual([200]);
      await vi.advanceTimersByTimeAsync(1);
    }
    await second.committed;
    second.release();
    expect({
      statuses,
      expected: received.map((value) => value.expectedUpdatedAt),
      row: await readback(),
    }).toMatchObject({
      statuses: [200, 200],
      expected: [1, 2],
      row: { name: 'Next edit in the same view', updated_at: 3 },
    });
    if (mode === 'manual') {
      await waitFor(() => expect(flowEditorState.isSaving).toBe(false));
      await fireEvent.click(panel.getByRole('button', { name: 'Apply changes' }));
      await waitFor(() => expect(statuses).toEqual([200, 200, 409]));
      expect(received.map((value) => value.expectedUpdatedAt)).toEqual([1, 2, 1]);
      expect(await readback()).toMatchObject({ name: 'Next edit in the same view', updated_at: 3 });
    }
  },
);

it('recovers a newer real edit even if the displayed preview changes before a late save ack', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(2);
  const ui = render(Editor);
  const panel = await sendProposal(ui.container);
  await panel.findByRole('button', { name: 'Apply changes' });
  rename('First manual edit');
  const first = holdNextAck();
  const saved = saveFlow();
  try {
    await first.committed;
    rename('Second manual edit');
    await sendProposal(ui.container);
    await waitFor(() => expect(flowEditorState.previewGraph).not.toBeNull());
    expect(JSON.parse(localStorage.getItem(durableKey) ?? '{}')).toMatchObject({
      name: 'Second manual edit',
      nodes: [],
      serverVersion: 1,
    });
    expect(await readback()).toMatchObject({ updated_at: 2, nodes: '[]' });
  } finally {
    first.release();
  }
  await saved;
  await loadFlow('flow-b');
  await loadFlow('flow-a');
  expect(flowEditorState).toMatchObject({
    flowName: 'Second manual edit',
    isDirty: true,
    draftConflict: false,
    previewGraph: null,
  });
  expect(JSON.parse(localStorage.getItem(durableKey) ?? '{}')).toMatchObject({
    serverVersion: 2,
    nodes: [],
  });
  expect(statuses).toEqual([200]);
});

it.each([undefined, '1', -1, 1.5])(
  'does not offer Apply for a proposal with invalid source revision %s',
  async (version) => {
    const ordinary = fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string, init?: RequestInit) => {
        if (input.endsWith('/copilot'))
          return Response.json({
            message: 'Unusable',
            proposedFlow: { nodes: [graphNode('unexpected')], edges: [] },
            validation: { ok: true, issues: [] },
            ...(version === undefined ? {} : { baseUpdatedAt: version }),
          });
        return ordinary(input, init);
      }),
    );
    const ui = render(Editor);
    const panel = await sendProposal(ui.container);
    expect(await panel.findByRole('alert')).toBeTruthy();
    expect(panel.queryByRole('button', { name: 'Apply changes' })).toBeNull();
    expect(flowEditorState.nodes).toEqual([]);
    expect(received).toEqual([]);
    expect(await readback()).toMatchObject({ updated_at: 1, nodes: '[]' });
  },
);

// Independent mounted/PGlite follow-ups. Append only in a disposable exact-tree export.
it('advances the manual-edit autosave lineage without writing the displayed proposal', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(2);
  const modeled = Promise.withResolvers<void>();
  const releaseModel = Promise.withResolvers<void>();
  auth.model.mockImplementationOnce(async () => {
    modeled.resolve();
    await releaseModel.promise;
  });
  const ui = render(Editor);
  const panel = await sendProposal(ui.container);
  await modeled.promise;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  releaseModel.resolve();
  const eventually = async (check: () => boolean) => {
    for (let spin = 0; spin < 40 && !check(); spin += 1)
      await new Promise((resolve) => setImmediate(resolve));
    expect(check()).toBe(true);
  };
  await eventually(() => Boolean(panel.queryByRole('button', { name: 'Apply changes' })));
  rename('First scheduled save');
  const first = holdNextAck();
  await vi.advanceTimersByTimeAsync(1999);
  expect(received).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  await first.committed;
  try {
    expect(await readback()).toMatchObject({ updated_at: 2 });
    const name = ui.getByRole('textbox', { name: 'Flow name' });
    await fireEvent.input(name, { target: { value: 'Second scheduled save' } });
    expect(JSON.parse(localStorage.getItem(durableKey) ?? '{}').serverVersion).toBe(1);
  } finally {
    first.release();
  }
  await eventually(() => !flowEditorState.isSaving);
  expect(JSON.parse(localStorage.getItem(durableKey) ?? '{}').serverVersion).toBe(2);
  const second = holdNextAck();
  await vi.advanceTimersByTimeAsync(1999);
  expect(statuses).toEqual([200]);
  await vi.advanceTimersByTimeAsync(1);
  await second.committed;
  second.release();
  await eventually(() => !flowEditorState.isDirty);
  expect(received.map((body) => body.expectedUpdatedAt)).toEqual([1, 2]);
  expect(statuses).toEqual([200, 200]);
  expect(await readback()).toMatchObject({
    name: 'Second scheduled save',
    updated_at: 3,
    nodes: '[]',
  });
  await fireEvent.click(panel.getByRole('button', { name: 'Apply changes' }));
  await eventually(() => statuses.length === 3);
  expect(received.map((body) => body.expectedUpdatedAt)).toEqual([1, 2, 1]);
  expect(statuses).toEqual([200, 200, 409]);
  expect(await readback()).toMatchObject({
    name: 'Second scheduled save',
    updated_at: 3,
    nodes: '[]',
  });
});

it.each(['memory', 'storage'] as const)(
  'offers late %s recovery when the editor reopened before the successful Apply ack',
  async (medium) => {
    vi.spyOn(Date, 'now').mockReturnValue(2);
    // The recovery map intentionally outlives views in one tab. Use a fresh scope
    // so another mounted test's held draft does not make this case pass too soon.
    scope.user.id = `late-owner-${medium}`;
    await pg.query("update flows set user_id = $1 where id = 'flow-a'", [scope.user.id]);
    const firstView = render(Editor);
    const blocked = vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
      throw new DOMException('fixture full storage', 'QuotaExceededError');
    });
    const panel = await sendProposal(firstView.container);
    const apply = await panel.findByRole('button', { name: 'Apply changes' });
    const acked = holdNextAck();
    let current: ReturnType<typeof render<typeof Editor>>;
    try {
      await fireEvent.click(apply);
      await acked.committed;
      expect(statuses).toEqual([200]);
      await fireEvent.input(firstView.getByRole('textbox', { name: 'Flow name' }), {
        target: { value: 'Draft after navigating early' },
      });
      flowEditorState.nodes = [...flowEditorState.nodes, graphNode('navigation-held-node')];
      markDirty();
      expect(
        localStorage.getItem(`flow-editor:draft:v2:["late-owner-${medium}","alpha","flow-a"]`),
      ).toBeNull();
      firstView.unmount();
      current = render(Editor);
      await current.findByRole('textbox', { name: 'Flow name' });
      expect(flowEditorState).toMatchObject({ flowName: 'First', isDirty: false });
      expect(current.queryByRole('button', { name: 'Download local drafts' })).toBeNull();
      if (medium === 'storage') blocked.mockRestore();
    } finally {
      acked.release();
    }

    // Probe the current-scope export to prove the late callback actually finished.
    const makeBlob = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:fixture');
    vi.spyOn(window.HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    await waitFor(() => {
      if (!makeBlob.mock.calls.length) downloadFlowDrafts();
      expect(makeBlob).toHaveBeenCalledTimes(1);
    });
    const saved = JSON.parse(await (makeBlob.mock.calls[0]?.[0] as Blob).text());
    expect(saved.drafts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'Draft after navigating early',
          nodes: expect.arrayContaining([expect.objectContaining({ id: 'navigation-held-node' })]),
        }),
      ]),
    );
    const offeredOnFirstReopen = Boolean(
      await current!.findByRole('button', { name: 'Download local drafts' }),
    );
    const notice = medium === 'memory' ? /only available in this tab/ : /local draft was kept/;
    expect(current!.getByText(notice)).toBeTruthy();
    expect(flowEditorState).toMatchObject({
      flowName: 'First',
      isDirty: false,
      graphWriteHeld: false,
    });
    expect(flowEditorState.nodes.map((node) => node.id)).not.toContain('navigation-held-node');
    expect(statuses).toEqual([200]);
    current!.unmount();
    const afterAck = render(Editor);
    const offeredOnReopenAfterAcknowledgment = Boolean(
      await afterAck.findByRole('button', { name: 'Download local drafts' }),
    );
    expect(await readback()).toMatchObject({ name: 'First', updated_at: 2 });
    expect({ offeredOnFirstReopen, offeredOnReopenAfterAcknowledgment }).toEqual({
      offeredOnFirstReopen: true,
      offeredOnReopenAfterAcknowledgment: true,
    });
    blocked.mockRestore();
  },
);

it('shows the saved title rather than marking a withheld newer title saved when storage is writable', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(2);
  const ui = render(Editor);
  const panel = await sendProposal(ui.container);
  const apply = await panel.findByRole('button', { name: 'Apply changes' });
  const acked = holdNextAck();
  try {
    await fireEvent.click(apply);
    await acked.committed;
    await fireEvent.input(ui.getByRole('textbox', { name: 'Flow name' }), {
      target: { value: 'Not saved with the graph Apply' },
    });
  } finally {
    acked.release();
  }
  await ui.findByRole('button', { name: 'Download local drafts' });
  const a = render(FlowActionIsland);
  expect(await readback()).toMatchObject({ name: 'First', updated_at: 2 });
  const kept = JSON.parse(localStorage.getItem(durableKey + ':recovery') ?? '[]').map(
    (raw: string) => JSON.parse(raw),
  );
  expect(kept).toEqual(
    expect.arrayContaining([expect.objectContaining({ name: 'Not saved with the graph Apply' })]),
  );
  expect(a.getByRole('button', { name: 'All changes saved' })).toBeTruthy();
  expect((ui.getByRole('textbox', { name: 'Flow name' }) as HTMLInputElement).value).toBe('First');
  expect(received).toHaveLength(1);
  expect(received[0]).not.toHaveProperty('name');
});

it.each(['actor', 'organization', 'flow', 'viewer', 'same scope with newer edits'] as const)(
  'late tab recovery respects the current view after switching to %s',
  async (target) => {
    vi.spyOn(Date, 'now').mockReturnValue(2);
    const owner = `scope-${target}`;
    scope.user.id = owner;
    await pg.query("update flows set user_id = $1 where id = 'flow-a'", [owner]);
    const storage = vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
      throw new DOMException('fixture full storage', 'QuotaExceededError');
    });
    const first = render(Editor);
    const panel = await sendProposal(first.container);
    const apply = await panel.findByRole('button', { name: 'Apply changes' });
    const acked = holdNextAck();
    let current: ReturnType<typeof render<typeof Editor>>;
    try {
      await fireEvent.click(apply);
      await acked.committed;
      rename('Departed view only');
      flowEditorState.nodes = [...flowEditorState.nodes, graphNode('departed-node')];
      markDirty();
      first.unmount();
      if (target === 'actor') scope.user.id = 'new-user';
      if (target === 'organization') scope.activeOrgId = 'beta';
      if (target === 'flow') auth.page.params.id = 'flow-b';
      if (target === 'viewer') auth.edit = false;
      current = render(Editor);
      if (target === 'viewer') await current.findByText('First', { exact: true });
      else await current.findByRole('textbox', { name: 'Flow name' });
      expect(current.queryByRole('button', { name: 'Download local drafts' })).toBeNull();

      if (target === 'same scope with newer edits') {
        rename('Reopened edit saved at 3');
        await saveFlow();
        expect(await readback()).toMatchObject({ name: 'Reopened edit saved at 3', updated_at: 3 });
        rename('Reopened editor still dirty');
        flowEditorState.nodes = [...flowEditorState.nodes, graphNode('current-node')];
        markDirty();
      }
    } finally {
      acked.release();
    }
    await acked.received;
    await new Promise((resolve) => setImmediate(resolve));

    const makeBlob = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:fixture');
    vi.spyOn(window.HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    if (target === 'same scope with newer edits') {
      const download = await current!.findByRole('button', { name: 'Download local drafts' });
      expect(flowEditorState).toMatchObject({
        flowName: 'Reopened editor still dirty',
        isDirty: true,
        graphWriteHeld: false,
      });
      expect(flowEditorState.nodes.map((node) => node.id)).toContain('current-node');
      expect(flowEditorState.nodes.map((node) => node.id)).not.toContain('departed-node');
      await fireEvent.click(download);
      const held = JSON.parse(await (makeBlob.mock.calls[0]?.[0] as Blob).text());
      expect(held.drafts).toContainEqual(expect.objectContaining({ name: 'Departed view only' }));
      await saveFlow();
      expect(received.map((body) => body.expectedUpdatedAt)).toEqual([1, 2, 3]);
      expect(await readback()).toMatchObject({
        name: 'Reopened editor still dirty',
        updated_at: 4,
      });
    } else {
      expect(current!.queryByRole('button', { name: 'Download local drafts' })).toBeNull();
      expect(current!.queryByText(/only available in this tab/)).toBeNull();
      downloadFlowDrafts();
      expect(makeBlob).not.toHaveBeenCalled();
      expect(await readback()).toMatchObject({ name: 'First', updated_at: 2 });

      current!.unmount();
      scope.user.id = owner;
      scope.activeOrgId = 'alpha';
      auth.page.params.id = 'flow-a';
      auth.edit = true;
      const reopened = render(Editor);
      await fireEvent.click(await reopened.findByRole('button', { name: 'Download local drafts' }));
      expect(makeBlob).toHaveBeenCalledTimes(1);
    }
    storage.mockRestore();
  },
);
