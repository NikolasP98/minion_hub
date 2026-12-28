// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { tick } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { page } from '../../../../tests/fixtures/pending-submission/page.svelte';
import OmnichatDock from './OmnichatDock.svelte';
import { pluginNavState, resetPluginNav, seedPluginNav } from '$lib/state/plugin-nav.svelte';
import { inactiveSimulation } from '$lib/role-simulation';

const wire = vi.hoisted(() => {
  type Frame = { event: string; payload: unknown };
  function createChannel() {
    const handlers = {
      receive: (_frame: Frame) => {},
      status: (_status: string) => {},
    };
    return {
      handlers,
      on: (_type: string, _filter: object, receive: typeof handlers.receive) => {
        handlers.receive = receive;
      },
      subscribe: (status: typeof handlers.status) => {
        handlers.status = status;
      },
    };
  }
  const channels = new Map<string, ReturnType<typeof createChannel>>();
  const client = {
    realtime: { setAuth: vi.fn(async () => {}) },
    channel: vi.fn((topic: string, _options: object) => {
      const channel = createChannel();
      channels.set(topic, channel);
      return channel;
    }),
    removeChannel: vi.fn(async () => 'ok'),
  };
  return { channels, client };
});

vi.mock('$app/state', () => import('../../../../tests/fixtures/pending-submission/page.svelte'));
vi.mock('$app/environment', () => ({ browser: true, dev: true, building: false, version: 'test' }));
vi.mock('$lib/supabase/client', () => ({ supabaseBrowser: () => wire.client }));
vi.mock('$lib/state/features/agent-notes.svelte', () => ({
  notesState: { open: true },
  togglePanel: vi.fn(),
}));

function conversation(content: string) {
  return {
    channel: 'whatsapp',
    chatId: 'synthetic-thread',
    accountId: 'synthetic-account',
    senderName: 'Fixture customer',
    direction: 'inbound',
    content,
  };
}

function commit() {
  return {
    event: 'message.committed',
    payload: {},
  };
}

async function advance(ms: number) {
  await vi.advanceTimersByTimeAsync(ms);
  await tick();
}

let listPreview: string;
let threadContent: string;
let switchOff: boolean;
const readMessages = vi.fn(async (input: string, _init?: RequestInit): Promise<Response> => {
  if (input === '/api/plugins/ui-list')
    return Response.json({
      off: switchOff ? ['whatsapp'] : [],
      entries: [],
      orgId: 'org-a',
      gatewayId: 'fixture-dev',
      buildChannel: 'dev',
    });
  const view = new URL(input, 'https://fixture.invalid').searchParams.get('view');
  if (view === 'conversations')
    return Response.json({ conversations: [conversation(listPreview)] });
  if (view === 'thread') {
    if (switchOff) return Response.json({ code: 'plugin_disabled' }, { status: 404 });
    return Response.json({
      messages: [
        {
          clientId: 'fixture-client-id',
          direction: 'inbound',
          senderName: 'Fixture customer',
          content: threadContent,
        },
      ],
    });
  }
  throw new Error(`Unexpected request: ${input}`);
});

const readsOf = (view: string) =>
  readMessages.mock.calls.filter(([url]) => url.includes(`view=${view}`));

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  wire.channels.clear();
  page.data.activeOrgId = 'org-a';
  Object.assign(page.data.user, { supabaseId: 'profile-a' });
  page.data.permissions.permissions = ['crm:view'];
  pluginNavState.off = [];
  switchOff = false;
  (page.data as Record<string, unknown>).orgGateway = false;
  listPreview = 'Initial conversation';
  threadContent = 'Initial bubble';
  vi.stubGlobal('fetch', readMessages);
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
});

afterEach(() => {
  cleanup();
  resetPluginNav();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('home dock message freshness', () => {
  it('does not render, read or subscribe for a member without CRM view', async () => {
    page.data.permissions.permissions = [];
    const view = render(OmnichatDock);
    await advance(60_500);
    expect(view.container.querySelector('aside')).toBeNull();
    expect(readMessages).not.toHaveBeenCalled();
    expect(wire.client.channel).not.toHaveBeenCalled();
  });

  it('hides and disconnects a previously visible dock on a refreshed permission denial', async () => {
    page.data.activeOrgId = 'org-revoked';
    const view = render(OmnichatDock);
    await advance(150);
    const channel = wire.channels.get('org:org-revoked:crm-messages:v1:profile-a')!;
    expect(screen.getByText('Initial conversation')).toBeTruthy();
    readMessages.mockResolvedValueOnce(new Response(null, { status: 403 }));

    channel.handlers.receive(commit());
    await advance(150);
    expect(view.container.querySelector('aside')).toBeNull();
    expect(wire.client.removeChannel).toHaveBeenCalledWith(channel);
  });

  it('updates the list and open thread from HTTP on a private Broadcast, with no healthy polls', async () => {
    render(OmnichatDock);
    await advance(0);
    expect(wire.client.channel).toHaveBeenCalledWith('org:org-a:crm-messages:v1:profile-a', {
      config: { private: true },
    });
    const channel = wire.channels.get('org:org-a:crm-messages:v1:profile-a')!;
    channel.handlers.status('SUBSCRIBED');
    await advance(150);
    expect(screen.getByText('Initial conversation')).toBeTruthy();

    listPreview = 'New committed preview';
    channel.handlers.receive(commit());
    channel.handlers.receive(commit());
    await advance(150);
    expect(screen.getByText('New committed preview')).toBeTruthy();
    expect(readsOf('conversations')).toHaveLength(2);
    await advance(60_000);
    expect(readsOf('conversations')).toHaveLength(2);

    await fireEvent.click(screen.getByText('Fixture customer'));
    await advance(0);
    expect(screen.getByText('Initial bubble')).toBeTruthy();
    threadContent = 'New committed bubble';
    channel.handlers.receive(commit());
    channel.handlers.receive(commit());
    await advance(150);
    expect(screen.getAllByText('New committed bubble')).toHaveLength(1);
    expect(readsOf('thread')).toHaveLength(2);
    expect(readsOf('thread').at(-1)?.[1]?.cache).toBe('no-store');
    expect(new Headers(readsOf('thread').at(-1)?.[1]?.headers).get('cache-control')).toBe(
      'no-cache',
    );
    await advance(15_000);
    expect(readsOf('thread')).toHaveLength(2);
  });

  it('drops an old org in-flight read, catches up the new org and ignores late old-topic frames', async () => {
    page.data.activeOrgId = 'org-switch-from';
    let returnOldRead: ((response: Response) => void) | undefined;
    readMessages.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          returnOldRead = resolve;
        }),
    );
    render(OmnichatDock);
    await advance(150);
    const previous = wire.channels.get('org:org-switch-from:crm-messages:v1:profile-a')!;
    expect(returnOldRead).toBeTypeOf('function');

    listPreview = 'New org preview';
    page.data.activeOrgId = 'org-switch-to';
    await tick();
    await advance(150);
    expect(wire.channels.has('org:org-switch-to:crm-messages:v1:profile-a')).toBe(true);
    expect(wire.client.removeChannel).toHaveBeenCalledWith(previous);

    returnOldRead?.(Response.json({ conversations: [conversation('Late old org preview')] }));
    previous.handlers.receive(commit());
    await advance(150);
    expect(screen.getByText('New org preview')).toBeTruthy();
    expect(screen.queryByText('Late old org preview')).toBeNull();
    expect(readsOf('conversations')).toHaveLength(2);
  });

  it('uses only outage polling, then catches up after a rejoin and a hidden-tab gap', async () => {
    page.data.activeOrgId = 'org-recovery';
    render(OmnichatDock);
    await advance(150);
    const channel = wire.channels.get('org:org-recovery:crm-messages:v1:profile-a')!;

    // No subscription yet. The existing list cadence still works.
    listPreview = 'Found by the list fallback';
    await advance(60_000);
    expect(screen.getByText('Found by the list fallback')).toBeTruthy();
    expect(readsOf('conversations')).toHaveLength(2);

    await fireEvent.click(screen.getByText('Fixture customer'));
    await advance(0);
    channel.handlers.status('SUBSCRIBED');
    await advance(150);
    const joinedReads = readsOf('thread').length;
    channel.handlers.status('TIMED_OUT');
    threadContent = 'Found by the thread fallback';
    await advance(15_150);
    expect(readsOf('thread')).toHaveLength(joinedReads + 1);
    expect(screen.getByText('Found by the thread fallback')).toBeTruthy();

    // The source committed more rows without a matching event reaching the app.
    threadContent = 'Recovered on rejoin';
    channel.handlers.status('SUBSCRIBED');
    await advance(150);
    expect(screen.getByText('Recovered on rejoin')).toBeTruthy();
    await advance(30_000);
    expect(readsOf('thread')).toHaveLength(joinedReads + 2);

    vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    document.dispatchEvent(new Event('visibilitychange'));
    threadContent = 'Recovered on tab visibility';
    await advance(150);
    expect(readsOf('thread')).toHaveLength(joinedReads + 2);
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    document.dispatchEvent(new Event('visibilitychange'));
    await advance(150);
    expect(screen.getByText('Recovered on tab visibility')).toBeTruthy();
  });

  const activation = (value: boolean | null | undefined) => {
    (page.data as Record<string, unknown>).orgGateway = value ?? false;
    pluginNavState.off = value === null ? null : [];
  };

  it('offers Open WhatsApp to a crm:view member without channels:view (spec 168 SC-01d)', async () => {
    activation(true);
    render(OmnichatDock);
    await advance(150);
    const link = screen.getByTestId('omni-open-whatsapp');
    expect(link.getAttribute('href')).toBe('/channels/whatsapp');
    expect(screen.getByText('Initial conversation')).toBeTruthy();
    activation(undefined);
  });

  it('shows Open WhatsApp only on a known-on activation; unknown, off, no gateway and a stale or empty plugin nav hide it (item 118)', async () => {
    // A plugin nav that is loaded but empty (ui-list failed) or stale says nothing here.
    pluginNavState.loaded = true;
    pluginNavState.enabledByPluginId = { whatsapp: true };
    activation(undefined); // layout value not known
    render(OmnichatDock);
    await advance(150);
    expect(screen.queryByTestId('omni-open-whatsapp')).toBeNull();
    activation(null); // the authoritative read failed
    await tick();
    expect(screen.queryByTestId('omni-open-whatsapp')).toBeNull();
    activation(true);
    await advance(150);
    expect(screen.getByTestId('omni-open-whatsapp')).toBeTruthy();
    activation(false); // off, or no gateway for this build channel, after a layout reload
    await advance(150);
    expect(screen.queryByTestId('omni-open-whatsapp')).toBeNull();
    // The dock's own conversations are other channels' too; they stay (legacy, mapped separately).
    expect(screen.getByText('Initial conversation')).toBeTruthy();
    pluginNavState.loaded = false;
    pluginNavState.enabledByPluginId = {};
    activation(undefined);
  });

  it('hides Open WhatsApp during a role simulation, whose session the page refuses, and keeps the conversations', async () => {
    activation(true);
    const data = page.data as Record<string, unknown>;
    data.roleSimulation = { ...inactiveSimulation(), active: true, roleKey: 'member' };
    try {
      render(OmnichatDock);
      await advance(150);
      expect(screen.getByText('Initial conversation')).toBeTruthy();
      expect(screen.queryByTestId('omni-open-whatsapp')).toBeNull();
      data.roleSimulation = inactiveSimulation(); // the ordinary session, still On
      await tick();
      expect(screen.getByTestId('omni-open-whatsapp')).toBeTruthy();
    } finally {
      delete data.roleSimulation;
    }
  });

  it('W0-9 leaves the native WhatsApp dock and its deep link available when Meta is Off', async () => {
    activation(true);
    pluginNavState.off = ['meta-graph'];
    render(OmnichatDock);
    await advance(150);
    expect(screen.getByTestId('omni-open-whatsapp').getAttribute('href')).toBe(
      '/channels/whatsapp',
    );
    await fireEvent.click(screen.getByText('Fixture customer'));
    await advance(150);
    expect(document.querySelectorAll('[data-composer-channel="whatsapp"]')).toHaveLength(1);
  });

  it('drops a selected WhatsApp thread, draft and composer on the Off hint', async () => {
    pluginNavState.off = [];
    const view = render(OmnichatDock);
    await advance(150);
    await fireEvent.click(screen.getByText('Fixture customer'));
    await advance(0);
    const composer = screen.getByRole('textbox');
    await fireEvent.input(composer, { target: { value: 'draft to discard' } });
    pluginNavState.off = ['whatsapp'];
    await advance(150);
    expect(screen.queryByText('Initial bubble')).toBeNull();
    expect(screen.queryByText('Fixture customer')).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(view.container.querySelector('[data-composer-channel="whatsapp"]')).toBeNull();
    pluginNavState.off = [];
  });

  it('T027 never mounts a cold Off thread and keeps a Telegram composer', async () => {
    pluginNavState.off = ['whatsapp'];
    const sibling = {
      ...conversation('Telegram preview'),
      channel: 'telegram',
      chatId: 'telegram-peer',
      senderName: 'Telegram peer',
    };
    readMessages.mockResolvedValueOnce(
      Response.json({ conversations: [conversation(listPreview), sibling] }),
    );
    const view = render(OmnichatDock);
    await advance(150);
    expect(screen.queryByText('Fixture customer')).toBeNull();
    await fireEvent.click(screen.getByText('Telegram peer'));
    await advance(150);
    expect(view.container.querySelectorAll('[data-composer-channel="telegram"]')).toHaveLength(1);
    expect(view.container.querySelector('[data-composer-channel="whatsapp"]')).toBeNull();
  });

  it.each([
    ['accepted', true],
    ['refused', false],
    ['no answer', false],
  ] as const)(
    'T029 settles one %s receipt outside a withdrawn dock thread',
    async (result, resumeBeforeReply) => {
      pluginNavState.off = [];
      render(OmnichatDock);
      await advance(150);
      await fireEvent.click(screen.getByText('Fixture customer'));
      await advance(0);
      let release!: (response: Response) => void;
      const held = new Promise<Response>((resolve) => {
        release = resolve;
      });
      readMessages.mockReturnValueOnce(held);
      await fireEvent.input(screen.getByRole('textbox'), { target: { value: 'held message' } });
      await fireEvent.click(screen.getByRole('button', { name: 'Send' }));
      expect(readMessages.mock.calls.some(([url]) => url === '/api/messages/send')).toBe(true);
      pluginNavState.off = ['whatsapp'];
      await advance(150);
      if (resumeBeforeReply) {
        pluginNavState.off = [];
        await advance(150);
      }
      const label = result === 'accepted' ? 'Sent' : result === 'refused' ? 'Not sent' : 'Unknown';
      if (result === 'accepted') release(Response.json({ ok: true, outcome: 'accepted' }));
      if (result === 'refused')
        release(Response.json({ code: 'refused', reason: 'invalid' }, { status: 422 }));
      await advance(result === 'no answer' ? 30_000 : 150);
      expect(screen.queryByText('held message')).toBeNull();
      expect(screen.getAllByText(new RegExp(`^${label}`))).toHaveLength(1);
      page.data.activeOrgId = 'org-new';
      await advance(0);
      expect(screen.queryByText(new RegExp(`^${label}`))).toBeNull();
      pluginNavState.off = [];
    },
  );

  it('T029 keeps one terminal receipt when the dock learns Off through a read before the hint', async () => {
    seedPluginNav({ orgId: 'org-a', gatewayId: 'fixture-dev', buildChannel: 'dev' }, [], {
      crmView: true,
      simulation: false,
    });
    render(OmnichatDock);
    await advance(150);
    await fireEvent.click(screen.getByText('Fixture customer'));
    await advance(0);
    let release!: (response: Response) => void;
    readMessages.mockReturnValueOnce(
      new Promise<Response>((resolve) => {
        release = resolve;
      }),
    );
    await fireEvent.input(screen.getByRole('textbox'), {
      target: { value: 'Synthetic held message' },
    });
    await fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    switchOff = true;
    wire.channels.get('org:org-a:crm-messages:v1:profile-a')!.handlers.receive(commit());
    await advance(150);
    expect(pluginNavState.off).toEqual(['whatsapp']);
    expect(screen.queryByText('Initial bubble')).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    const readsAfterOff = readsOf('thread').length;
    release(Response.json({ outcome: 'accepted', recorded: false }));
    await advance(60_000);
    expect(readsOf('thread')).toHaveLength(readsAfterOff);
    expect(screen.getAllByText('Sent')).toHaveLength(1);
    expect(readMessages.mock.calls.filter(([url]) => url === '/api/messages/send')).toHaveLength(1);
  });

  it('drops a 404-refused dock draft on re-enable and settles the admitted request once', async () => {
    seedPluginNav({ orgId: 'org-a', gatewayId: 'fixture-dev', buildChannel: 'dev' }, [], {
      crmView: true,
      simulation: false,
    });
    render(OmnichatDock);
    await advance(150);
    await fireEvent.click(screen.getByText('Fixture customer'));
    await advance(0);
    let release!: (response: Response) => void;
    readMessages.mockReturnValueOnce(
      new Promise<Response>((resolve) => {
        release = resolve;
      }),
    );
    await fireEvent.input(screen.getByRole('textbox'), {
      target: { value: 'Synthetic dock admission' },
    });
    await fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    switchOff = true;
    readMessages.mockResolvedValueOnce(Response.json({ code: 'plugin_disabled' }, { status: 404 }));
    await fireEvent.input(screen.getByRole('textbox'), {
      target: { value: 'Synthetic refused dock draft' },
    });
    await fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await advance(150);
    expect(pluginNavState.off).toEqual(['whatsapp']);
    expect(screen.queryByRole('textbox')).toBeNull();

    switchOff = false;
    pluginNavState.off = [];
    await advance(150);
    await fireEvent.click(screen.getByText('Fixture customer'));
    await advance(0);
    expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('');
    release(Response.json({ outcome: 'accepted' }));
    await advance(150);
    expect(screen.getAllByText('Sent')).toHaveLength(1);
    expect(readMessages.mock.calls.filter(([url]) => url === '/api/messages/send')).toHaveLength(2);
  });
});
