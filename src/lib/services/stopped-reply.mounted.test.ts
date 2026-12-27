// @vitest-environment happy-dom
/** A reply stopped before any text says so in every chat that has Stop, until the next send. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { GatewayClient as SharedClient, HelloOk } from '@minion-stack/shared';
import type { Host } from '$lib/types/host';

const harness = vi.hoisted(() => ({
  clients: [] as Array<{
    options: ConstructorParameters<typeof SharedClient>[0];
    request: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
    resolve: (hello: HelloOk) => void;
  }>,
  hosts: {
    activeHostId: 'a',
    hosts: [
      { id: 'a', name: 'A', url: 'wss://a.invalid', lastConnectedAt: null },
      { id: 'b', name: 'B', url: 'wss://b.invalid', lastConnectedAt: null },
    ] as Host[],
  },
  user: { user: { id: 'actor' }, orgId: 'org' },
}));
vi.mock('@minion-stack/shared', async (original) => ({
  ...(await original<typeof import('@minion-stack/shared')>()),
  GatewayClient: class {
    readonly request = vi.fn(async () => ({}));
    beginRequest = vi.fn(async (_method: string, params: { idempotencyKey: string }) => ({
      runId: params.idempotencyKey,
    }));
    readonly close = vi.fn();
    readonly options;
    resolve!: (hello: HelloOk) => void;
    constructor(options: ConstructorParameters<typeof SharedClient>[0]) {
      this.options = options;
      harness.clients.push(this);
    }
    setParentTraceparent() {}
    connect() {
      return new Promise<HelloOk>((resolve) => {
        this.resolve = resolve;
      });
    }
    getSocket() {
      return null;
    }
  },
}));
vi.mock('$lib/state/features/hosts.svelte', () => ({
  hostsState: harness.hosts,
  getActiveHost: () => harness.hosts.hosts.find((host) => host.id === harness.hosts.activeHostId),
  fetchHostToken: vi.fn(async () => 'disposable-token'),
  updateHost: vi.fn(async () => {}),
  saveLastActiveHost: vi.fn(),
  getOrgAssignedHost: vi.fn(),
  revalidateChannel: vi.fn(async () => null),
}));
vi.mock('$lib/state/features/user.svelte', () => ({ userState: harness.user }));
vi.mock('$lib/state/workshop/workshop.svelte', () => ({
  autoSave: vi.fn(),
  resetWorkshop: vi.fn(),
}));
vi.mock('$lib/query/client', () => ({ queryClient: { invalidateQueries: vi.fn() } }));
vi.mock('$lib/state/features/agent-groups.svelte', () => ({ loadAgentGroups: vi.fn() }));
vi.mock('$lib/access/can.svelte', () => ({ canViewPath: () => true, canAct: () => false }));
vi.mock('$lib/state/config/config.svelte', () => ({
  configState: { loaded: false },
  loadConfig: vi.fn(),
}));
vi.mock('$lib/state/ui/toast.svelte', () => ({
  toastError: vi.fn(),
  toastInfo: vi.fn(),
  toastSuccess: vi.fn(),
  toastWarning: vi.fn(),
}));

import { wsConnect, wsDisconnect } from '$lib/services/gateway.svelte';
const settle = async () => {
  for (let i = 0; i < 16; i++) await Promise.resolve();
};
function hello(version: string): HelloOk {
  return {
    type: 'hello-ok',
    protocol: 3,
    server: { version, connId: 'fixture-' + version },
    features: { methods: [], events: [] },
    snapshot: { presence: [], health: {}, stateVersion: { presence: 0, health: 0 }, uptimeMs: 0 },
    policy: { maxPayload: 100000, maxBufferedBytes: 100000, tickIntervalMs: 30000 },
  };
}
function authenticate(index: number, version: string) {
  const client = harness.clients[index];
  const payload = hello(version);
  client.options.onAuthenticated?.(payload, { generation: 1 });
  client.resolve(payload);
  return client;
}
beforeEach(() => {
  vi.stubGlobal(
    'WebSocket',
    class {
      constructor() {
        throw new Error('PROBE_NETWORK_FORBIDDEN');
      }
    },
  );
  harness.hosts.activeHostId = 'a';
  harness.user.user.id = 'actor';
  harness.user.orgId = 'org';
  harness.clients.length = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('{"flows":[],"servers":[]}')),
  );
});
afterEach(() => {
  wsDisconnect();
  vi.unstubAllGlobals();
});

import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { flushSync, type ComponentProps } from 'svelte';
import Home from '../../routes/(app)/home/+page.svelte';
import FloatingAssistant from '$lib/components/layout/FloatingAssistant.svelte';
import ChatPanel from '$lib/components/chat/ChatPanel.svelte';
import { page } from '../../../tests/fixtures/pending-submission/page.svelte';
import { resetAcceptedRuns } from '$lib/assistant/accepted-runs';
import { closeAssistant, openAssistant } from '$lib/state/features/assistant.svelte';
import { loadChatHistory } from '$lib/services/gateway/chat-rpc';
import { ensureAgentChat } from '$lib/state/chat/chat.svelte';
import * as m from '$lib/paraglide/messages';
vi.mock('@sentry/sveltekit', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock('$app/state', async () => import('../../../tests/fixtures/pending-submission/page.svelte'));
vi.mock('$lib/assistant/turn-router', async (original) => ({
  ...(await original<typeof import('$lib/assistant/turn-router')>()),
  requestRouteDecisionWithEvidence: async () => ({ decision: null, attempt: null }),
}));
vi.mock('$lib/state/features/voice-call.svelte', () => ({
  voiceCall: { active: false },
  mouth: {},
  startCall: vi.fn(),
  endCall: vi.fn(),
  toggleMute: vi.fn(),
}));

const sessionKey = 'agent:owned:main';
beforeEach(() => {
  flushSync(() => {
    page.data.user.id = 'actor';
    page.data.activeOrgId = 'org';
    page.data.personalAgent.agent.agentId = 'owned';
    page.url = new URL('http://localhost/home');
  });
  Object.assign(ensureAgentChat('owned'), {
    sending: false,
    runId: null,
    sessionKey,
    messages: [],
    stream: null,
    streamMessage: null,
    lastError: null,
    stoppedWithoutAnswer: false,
  });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  if (!Element.prototype.animate)
    Element.prototype.animate = (() => ({
      cancel() {},
      finished: Promise.resolve(),
    })) as unknown as typeof Element.prototype.animate;
});
afterEach(() => {
  closeAssistant();
  cleanup();
  resetAcceptedRuns();
  vi.restoreAllMocks();
});

const surfaces = {
  home: () =>
    render(Home, {
      data: {
        user: { id: 'actor' },
        activeOrgId: 'org',
        personalAgent: { agent: { agentId: 'owned' } },
      } as unknown as ComponentProps<typeof Home>['data'],
    }),
  'floating assistant': () => {
    page.url = new URL('http://localhost/agents');
    const view = render(FloatingAssistant);
    flushSync(() => openAssistant());
    return view;
  },
  'chat panel': () => render(ChatPanel, { agentId: 'owned' }),
};

async function open(surface: keyof typeof surfaces) {
  await wsConnect();
  const client = authenticate(0, 'stopped-reply');
  await settle();
  const view = surfaces[surface]();
  const chat = ensureAgentChat('owned');
  const send = async (text: string) => {
    const input = await waitFor(() => view.getByRole('textbox') as HTMLTextAreaElement);
    await fireEvent.input(input, { target: { value: text } });
    await fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(chat.runId).toBeTruthy());
  };
  const abort = async (text?: string) => {
    client.options.onEvent?.({
      type: 'event',
      event: 'chat',
      payload: {
        sessionKey,
        runId: chat.runId,
        state: 'aborted',
        stopReason: 'rpc',
        message: text && { role: 'assistant', content: [{ type: 'text', text }] },
      },
    } as never);
    await settle();
    flushSync();
  };
  const note = () => view.queryByText(m.chat_stoppedBeforeAnswer());
  return { view, chat, send, abort, note };
}

it.each(Object.keys(surfaces) as Array<keyof typeof surfaces>)(
  '%s: shows the note for a stop without text and clears it on the next send',
  async (surface) => {
    const { chat, send, abort, note } = await open(surface);
    await send('First question');
    expect(note()).toBeNull();
    await abort();
    expect(note()?.closest('[role="status"]')).toBeTruthy();
    expect(chat.lastError).toBeNull();
    await send('Second question');
    flushSync();
    expect(note()).toBeNull();
  },
);

it.each(Object.keys(surfaces) as Array<keyof typeof surfaces>)(
  '%s: keeps partial text and shows no note',
  async (surface) => {
    const { view, send, abort, note } = await open(surface);
    await send('First question');
    await abort('Partial fixture reply');
    await waitFor(() => expect(view.getByText('Partial fixture reply')).toBeTruthy());
    expect(note()).toBeNull();
  },
);

it('does not carry the note into another conversation', async () => {
  const { send, abort, note } = await open('chat panel');
  await send('First question');
  await abort();
  expect(note()).toBeTruthy();
  void loadChatHistory('owned', 'agent:owned:chat:other');
  flushSync();
  expect(note()).toBeNull();
});
