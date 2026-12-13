// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { tick } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { page } from '../../../../tests/fixtures/pending-submission/page.svelte';
import OmnichatDock from './OmnichatDock.svelte';
import { pluginNavState } from '$lib/state/plugin-nav.svelte';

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
const readMessages = vi.fn(async (input: string, _init?: RequestInit): Promise<Response> => {
  const view = new URL(input, 'https://fixture.invalid').searchParams.get('view');
  if (view === 'conversations')
    return Response.json({ conversations: [conversation(listPreview)] });
  if (view === 'thread') {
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
  listPreview = 'Initial conversation';
  threadContent = 'Initial bubble';
  vi.stubGlobal('fetch', readMessages);
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
});

afterEach(() => {
  cleanup();
  delete (page.data as { whatsappEnabled?: boolean }).whatsappEnabled;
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
    (page.data as Record<string, unknown>).whatsappActive = value;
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
    await tick();
    expect(screen.getByTestId('omni-open-whatsapp')).toBeTruthy();
    activation(false); // off, or no gateway for this build channel, after a layout reload
    await tick();
    expect(screen.queryByTestId('omni-open-whatsapp')).toBeNull();
    // The dock's own conversations are other channels' too; they stay (legacy, mapped separately).
    expect(screen.getByText('Initial conversation')).toBeTruthy();
    pluginNavState.loaded = false;
    pluginNavState.enabledByPluginId = {};
    activation(undefined);
  });

  it('with WhatsApp switched off hides Open WhatsApp, its chats and an open WhatsApp composer, and brings them back on re-enable (spec 168 owner rule)', async () => {
    const mixed = vi.fn(async (input: string, init?: RequestInit): Promise<Response> => {
      const view = new URL(input, 'https://fixture.invalid').searchParams.get('view');
      if (view === 'conversations') {
        return Response.json({
          conversations: [
            conversation(listPreview),
            {
              ...conversation('Telegram synthetic preview'),
              channel: 'telegram',
              chatId: 'tg-thread',
              senderName: 'Telegram customer',
            },
          ],
        });
      }
      return readMessages(input, init);
    });
    vi.stubGlobal('fetch', mixed);
    activation(true);
    render(OmnichatDock);
    await advance(150);
    expect(screen.getByTestId('omni-open-whatsapp')).toBeTruthy();
    await fireEvent.click(screen.getByText('Fixture customer'));
    await advance(0);
    expect(screen.getByText('Initial bubble')).toBeTruthy();

    // The layout reload after the admin's toggle (or a focus recheck) carries the switch.
    page.data = { ...page.data, whatsappEnabled: false, whatsappActive: false } as typeof page.data;
    await advance(150);
    expect(screen.queryByTestId('omni-open-whatsapp')).toBeNull();
    expect(screen.queryByText('Initial bubble')).toBeNull();
    expect(screen.queryByText('Fixture customer')).toBeNull();
    expect(screen.getByText('Telegram customer')).toBeTruthy();

    // Spec 201 review: a late WhatsApp insert reaches this viewer only as the per-viewer
    // `message.committed` hint with an empty payload (no channel, account or chat). Even if a
    // refetch still carried a WhatsApp row, the dock keeps it out; Telegram keeps updating.
    const channel = wire.channels.get('org:org-a:crm-messages:v1:profile-a')!;
    listPreview = 'Late WhatsApp after off';
    const readsBefore = mixed.mock.calls.length;
    channel.handlers.receive(commit());
    await advance(150);
    expect(mixed.mock.calls.length).toBeGreaterThan(readsBefore);
    expect(commit().payload).toEqual({});
    expect(screen.queryByText('Late WhatsApp after off')).toBeNull();
    expect(screen.getByText('Telegram customer')).toBeTruthy();

    page.data = { ...page.data, whatsappEnabled: true, whatsappActive: true } as typeof page.data;
    await advance(150);
    expect(screen.getByTestId('omni-open-whatsapp')).toBeTruthy();
    expect(screen.getByText('Fixture customer')).toBeTruthy();
    delete (page.data as { whatsappEnabled?: boolean }).whatsappEnabled;
    activation(undefined);
  });
});

describe('home dock with WhatsApp switched off on a continuously visible display (review 142 finding 6)', () => {
  const telegram = {
    ...conversation('Telegram synthetic preview'),
    channel: 'telegram',
    chatId: 'tg-thread',
    senderName: 'Telegram customer',
  };
  const disabled = () => Response.json({ code: 'plugin_disabled' }, { status: 404 });
  let serverOff: boolean;
  // The server's view: with the switch off, the list drops WhatsApp and its thread and
  // reply answer 404 plugin_disabled. The layout's switch value is never refreshed here.
  const server = vi.fn(async (input: string, _init?: RequestInit): Promise<Response> => {
    const url = new URL(input, 'https://fixture.invalid');
    const off = serverOff;
    if (url.pathname === '/api/messages/send') return off ? disabled() : Response.json({});
    const view = url.searchParams.get('view');
    if (view === 'conversations') {
      const rows = [conversation('WhatsApp preview'), telegram];
      return Response.json({
        conversations: off ? rows.filter((r) => r.channel !== 'whatsapp') : rows,
      });
    }
    const channel = url.searchParams.get('channel');
    if (off && channel === 'whatsapp') return disabled();
    return Response.json({
      messages: [
        { clientId: `${channel}-bubble`, direction: 'inbound', content: `${channel} bubble` },
      ],
    });
  });
  const threadReads = (channel: string) =>
    server.mock.calls.filter(
      ([url]) => url.includes('view=thread') && url.includes(`channel=${channel}`),
    ).length;
  const composer = (view: { container: HTMLElement }) =>
    view.container.querySelector<HTMLInputElement>('.reply-input');

  async function openLive(orgId: string, name: string) {
    page.data.activeOrgId = orgId;
    const view = render(OmnichatDock);
    await advance(0);
    wire.channels.get(`org:${orgId}:crm-messages:v1:profile-a`)!.handlers.status('SUBSCRIBED');
    await advance(150);
    await fireEvent.click(screen.getByText(name));
    await advance(0);
    return view;
  }

  beforeEach(() => {
    serverOff = false;
    vi.stubGlobal('fetch', server);
  });

  it('a thread read answering plugin_disabled closes and purges the open WhatsApp thread, composer and draft with no focus event', async () => {
    const view = await openLive('org-off-read', 'Fixture customer');
    expect(screen.getByText('whatsapp bubble')).toBeTruthy();
    await fireEvent.input(composer(view)!, { target: { value: 'Unsent WhatsApp reply' } });

    serverOff = true; // another admin switched WhatsApp off; this tab never loses focus
    await advance(60_150);
    expect(screen.queryByText('whatsapp bubble')).toBeNull();
    expect(composer(view)).toBeNull();
    expect(screen.queryByText('Fixture customer')).toBeNull();
    expect(screen.getByText('Telegram customer')).toBeTruthy();

    // The dock no longer targets the WhatsApp thread, on a timer or on a commit hint.
    const reads = threadReads('whatsapp');
    await advance(120_000);
    wire.channels.get('org:org-off-read:crm-messages:v1:profile-a')!.handlers.receive(commit());
    await advance(150);
    expect(threadReads('whatsapp')).toBe(reads);

    // The draft did not survive into another thread.
    await fireEvent.click(screen.getByText('Telegram customer'));
    await advance(0);
    expect(composer(view)!.value).toBe('');
  });

  it('a reply answering plugin_disabled purges the thread, its pending bubble and the composer', async () => {
    const view = await openLive('org-off-reply', 'Fixture customer');
    await fireEvent.input(composer(view)!, { target: { value: 'Reply after off' } });
    serverOff = true;
    await fireEvent.keyDown(composer(view)!, { key: 'Enter' });
    await advance(0);
    expect(screen.queryByText('Reply after off')).toBeNull();
    expect(screen.queryByText('whatsapp bubble')).toBeNull();
    expect(composer(view)).toBeNull();
    const reads = threadReads('whatsapp');
    await advance(120_000);
    expect(threadReads('whatsapp')).toBe(reads);
    expect(screen.getByText('Telegram customer')).toBeTruthy();
  });

  it('an open Telegram thread, its draft and its live recheck survive WhatsApp switching off', async () => {
    const view = await openLive('org-off-telegram', 'Telegram customer');
    await fireEvent.input(composer(view)!, { target: { value: 'Telegram draft' } });
    serverOff = true;
    page.data = { ...page.data, whatsappEnabled: false } as typeof page.data;
    const reads = threadReads('telegram');
    await advance(60_150);
    expect(threadReads('telegram')).toBeGreaterThan(reads);
    expect(screen.getByText('telegram bubble')).toBeTruthy();
    expect(composer(view)!.value).toBe('Telegram draft');
  });

  it('load-more after Off asks for the offset the server paginated over and shows every Telegram row once', async () => {
    // 60 rows, every third one WhatsApp; the server pages over the list without WhatsApp when off.
    const all = Array.from({ length: 60 }, (_, i) => ({
      ...conversation(`preview ${i}`),
      channel: i % 3 === 0 ? 'whatsapp' : 'telegram',
      chatId: `chat-${i}`,
      senderName: `Row ${i}`,
    }));
    const pager = vi.fn(async (input: string): Promise<Response> => {
      const url = new URL(input, 'https://fixture.invalid');
      const list = serverOff ? all.filter((r) => r.channel !== 'whatsapp') : all;
      const offset = Number(url.searchParams.get('offset') ?? 0);
      return Response.json({ conversations: list.slice(offset, offset + 25) });
    });
    vi.stubGlobal('fetch', pager);
    page.data.activeOrgId = 'org-off-load-more';
    const view = render(OmnichatDock);
    await advance(150);
    const loadMore = () =>
      fireEvent.click(view.container.querySelector<HTMLButtonElement>('.load-more')!);
    await loadMore(); // rows 0–49 loaded, WhatsApp included
    await advance(0);

    serverOff = true;
    page.data = { ...page.data, whatsappEnabled: false } as typeof page.data;
    await advance(150); // the switch refresh replaces page 1, a mixed tail stays
    await loadMore();
    await advance(0);
    const offsets = pager.mock.calls
      .map(([url]) => new URL(url, 'https://x.invalid'))
      .map((u) => u.searchParams.get('offset'));
    expect(offsets.at(-1)).toBe('33'); // Telegram rows among 0–49; old code asked for 37
    for (const row of all) {
      const shown = screen.queryAllByText(row.senderName).length;
      expect(shown, row.senderName).toBe(row.channel === 'telegram' ? 1 : 0);
    }
  });
});
