import { mount } from 'svelte';
import '$lib/../app.css';
import PageEditor from '$lib/components/custom-pages/PageEditor.svelte';
import { pageCommand, type CustomPageDocument, type SavedPage } from '$lib/custom-pages/document';
import { runAssistantUiCalls } from '$lib/assistant/dispatch';
import {
  claimRunFinal,
  createAcceptedSurface,
  registerSubmittedRun,
} from '$lib/assistant/accepted-runs';
import {
  getPageContextRevision,
  onPageContextChange,
  setPageContextLocation,
} from '$lib/assistant/page-context';
import { createPendingSubmissions } from '$lib/assistant/pending-submission';

let page: SavedPage = {
  id: '92a8cbfb-de4c-42c8-84f3-441462d658bd',
  title: 'Catalog review',
  revision: 1,
  document: { components: [], actions: [] },
};
const documentFixture: CustomPageDocument = {
  components: [
    { id: 'category', kind: 'select', label: 'Category', options: ['Equipment', 'Supplies'] },
    {
      id: 'products',
      kind: 'table',
      label: 'Products',
      dataset: 'finance.products',
      columns: ['code', 'name', 'category'],
      filter: { kind: 'filterEq', componentId: 'category', column: 'category' },
    },
    { id: 'refresh', kind: 'button', label: 'Refresh catalog', actionId: 'read_products' },
  ],
  actions: [{ id: 'read_products', kind: 'dataset.read', tableId: 'products' }],
};
const rows = [
  { code: 'EQ-01', name: 'Exam lamp', category: 'Equipment' },
  { code: 'SU-01', name: 'Cotton rolls', category: 'Supplies' },
  { code: 'SU-02', name: 'Nitrile gloves', category: 'Supplies' },
];
const proof = { requests: [] as string[], deny: false, revision: 1, ready: false };
Object.defineProperty(window, '__customPageFixture', { value: proof });
const browserFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  if (typeof input !== 'string' || !input.startsWith('/api/')) return browserFetch(input, init);
  if (input === '/api/sandbox/datasets') return Response.json({ datasets: [] });
  if (input !== '/api/custom-pages/' + page.id) return Response.json({}, { status: 404 });
  const command = pageCommand.parse(JSON.parse(String(init?.body)));
  proof.requests.push(command.kind);
  if (command.revision !== page.revision)
    return Response.json({ error: 'revision_conflict' }, { status: 409 });
  if (command.kind === 'validate')
    return Response.json({ kind: 'validated', document: command.document });
  if (command.kind === 'commit') {
    page = { ...page, revision: page.revision + 1, document: command.document };
    proof.revision = page.revision;
    return Response.json({ kind: 'committed', page });
  }
  if (command.kind === 'invoke') {
    await new Promise((done) => setTimeout(done, 500));
    if (proof.deny) return Response.json({ error: 'dataset_forbidden' }, { status: 403 });
  }
  return Response.json({
    kind: 'rows',
    componentId: 'products',
    value: {
      columns: ['code', 'name', 'category'].map((name) => ({ name, type: 'text' })),
      rows:
        command.kind === 'load'
          ? rows
          : [...rows, { code: 'SU-03', name: 'Procedure trays', category: 'Supplies' }],
      limited: false,
    },
  });
};
const scope = {
  actorId: 'fixture',
  orgId: 'fixture',
  agentId: 'fixture',
  sessionKey: 'agent:fixture:main',
};
const surface = createAcceptedSurface({ readScope: () => scope, followUp: async () => true });
onPageContextChange((change) => surface.contextChanged(change));
setPageContextLocation('/home/pages/' + page.id);
const pending = createPendingSubmissions();
pending.setScope(scope);
const stage = document.getElementById('fixture-stage');
const target = document.getElementById('fixture-app');
if (!target || !stage) throw new Error('Missing fixture nodes');
mount(PageEditor, { target, props: { initial: page } });
stage.addEventListener('click', async () => {
  const turn = pending.begin(0, getPageContextRevision());
  const binding = registerSubmittedRun(turn.submissionId, { surface, pending: turn });
  if (!binding) throw new Error('Fixture turn was not accepted');
  pending.commit(turn, getPageContextRevision(), () => ({
    status: 'submitted',
    runId: binding.runId,
  }));
  pending.finish(turn);
  const fence = String.fromCharCode(96).repeat(3);
  const text =
    fence +
    'minion-ui\n' +
    JSON.stringify({ tool: 'custom_pages.stage', input: documentFixture }) +
    '\n' +
    fence;
  await runAssistantUiCalls(
    'fixture',
    text,
    scope.sessionKey,
    claimRunFinal(binding.runId, binding.sessionKey),
  );
});
proof.ready = true;
