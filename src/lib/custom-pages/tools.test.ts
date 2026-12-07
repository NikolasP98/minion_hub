import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  claimRunFinal,
  createAcceptedSurface,
  registerSubmittedRun,
  resetAcceptedRuns,
} from '$lib/assistant/accepted-runs';
import {
  getPageContextRevision,
  onPageContextChange,
  setPageContextLocation,
} from '$lib/assistant/page-context';
import { createPendingSubmissions } from '$lib/assistant/pending-submission';
import { runAssistantUiCalls } from '$lib/assistant/dispatch';
import { executeTool, hasTool } from '$lib/assistant/model-context';
import type { SavedPage } from './document';
import { registerCustomPageTools, stageToolName } from './tools';

const fixture: SavedPage = {
  id: '78912225-22a7-438d-8f80-96ff07c44645',
  title: 'Catalog',
  revision: 1,
  document: { components: [], actions: [] },
};
const proposal = {
  components: [
    {
      kind: 'table',
      id: 'inventory',
      label: 'Inventory',
      dataset: 'finance.products',
      columns: ['code'],
    },
  ],
  actions: [],
};
const reply =
  '\x60\x60\x60minion-ui\n' +
  JSON.stringify({ tool: stageToolName, input: proposal }) +
  '\n\x60\x60\x60';
const disposers: (() => void)[] = [];
function setup() {
  const controller = new AbortController();
  const stage = vi.fn(() => true);
  const tool = registerCustomPageTools(() => fixture, stage, controller.signal);
  const scope = {
    actorId: 'actor',
    orgId: 'org',
    agentId: 'agent',
    sessionKey: 'agent:agent:main',
  };
  const surface = createAcceptedSurface({ readScope: () => scope, followUp: async () => true });
  const off = onPageContextChange((change) => surface.contextChanged(change));
  disposers.push(() => {
    off();
    surface.dispose();
    controller.abort();
    tool.dispose();
  });
  setPageContextLocation('/home/pages/' + fixture.id);
  const pending = createPendingSubmissions();
  pending.setScope(scope);
  function submit() {
    const turn = pending.begin(0, getPageContextRevision());
    const binding = registerSubmittedRun(turn.submissionId, { pending: turn, surface });
    if (!binding) throw new Error('fixture turn was not accepted');
    pending.commit(turn, getPageContextRevision(), () => ({
      status: 'submitted',
      runId: binding.runId,
    }));
    pending.finish(turn);
    return binding;
  }
  function send() {
    const binding = submit();
    return runAssistantUiCalls(
      'agent',
      reply,
      binding.sessionKey,
      claimRunFinal(binding.runId, binding.sessionKey),
    );
  }
  return { controller, stage, send, submit, scope, surface };
}

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose();
  vi.unstubAllGlobals();
  resetAcceptedRuns();
});

describe('custom page tools use the ordinary accepted-turn dispatcher', () => {
  it('stages a validated document without writing, and rejects direct or unmounted calls', async () => {
    const { send, stage, controller } = setup();
    const fetcher = vi.fn(async (_url: string, _init?: RequestInit) =>
      Response.json({ kind: 'validated', document: proposal }),
    );
    vi.stubGlobal('fetch', (url: string, init?: RequestInit) =>
      url.startsWith('/api/custom-pages/')
        ? fetcher(url, init)
        : Promise.resolve(Response.json({})),
    );
    await executeTool(stageToolName, proposal);
    expect(fetcher).not.toHaveBeenCalled();
    await send();
    expect(fetcher).toHaveBeenCalledOnce();
    const [url, init] = fetcher.mock.calls[0];
    expect(url).toBe('/api/custom-pages/' + fixture.id);
    expect(JSON.parse(String(init?.body))).toEqual({
      kind: 'validate',
      revision: 1,
      document: proposal,
    });
    expect(stage).toHaveBeenCalledExactlyOnceWith({ revision: 1, document: proposal });
    controller.abort();
    expect(hasTool(stageToolName)).toBe(false);
  });

  it.each(['navigation', 'org', 'stop', 'new turn'] as const)(
    'does not stage a late result after %s',
    async (reason) => {
      const { send, submit, stage, scope, surface } = setup();
      let release: ((response: Response) => void) | undefined;
      let completeReceipt: (() => void) | undefined;
      const invoked = new Promise<void>((done) => {
        completeReceipt = done;
      });
      vi.stubGlobal('fetch', (url: string) =>
        url.startsWith('/api/custom-pages/')
          ? new Promise<Response>((resolve) => {
              release = resolve;
              completeReceipt?.();
            })
          : Promise.resolve(Response.json({})),
      );
      const result = send();
      await Promise.race([invoked, result]);
      expect(release).toBeTypeOf('function');
      if (reason === 'navigation') setPageContextLocation('/home/pages/other');
      if (reason === 'org') {
        scope.orgId = 'different';
        surface.updateScope();
      }
      if (reason === 'stop') surface.stop();
      if (reason === 'new turn') submit();
      release?.(Response.json({ kind: 'validated', document: proposal }));
      await result;
      expect(stage).not.toHaveBeenCalled();
    },
  );
});
