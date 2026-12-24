// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/svelte';
import { tick } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as m from '$lib/paraglide/messages';
import { pluginNavState, resetPluginNav, seedPluginNav } from '$lib/state/plugin-nav.svelte';
import { page } from '../../../../../tests/fixtures/pending-submission/page.svelte';

const watch = vi.hoisted(() => ({
  opts: null as null | {
    profileId?: string;
    fallbackMs: number;
    refresh: () => Promise<unknown>;
    onStatus?: (live: boolean) => void;
    onRefreshError?: (err: unknown) => void;
  },
}));

vi.mock('$app/state', () => import('../../../../../tests/fixtures/pending-submission/page.svelte'));
vi.mock('$app/environment', () => ({ browser: true, dev: true, building: false, version: 'test' }));
vi.mock('$lib/access/can.svelte', async (load) => ({
  ...(await load<typeof import('$lib/access/can.svelte')>()),
  canAct: () => true,
  canViewPath: () => true,
}));
const nav = vi.hoisted(() => ({ invalidateAll: vi.fn(async () => {}) }));
vi.mock('$app/navigation', () => ({ invalidateAll: nav.invalidateAll, replaceState: () => {} }));

vi.mock('$lib/realtime/message-refresh', () => ({
  watchMessageChanges: (opts: typeof watch.opts) => {
    watch.opts = opts;
    return { stop: vi.fn(), setFallbackMs: vi.fn() };
  },
}));

import WhatsAppPage from './+page.svelte';

const front = {
  accountId: '51900000663',
  label: 'Recepción',
  masked: '…663',
  personal: true,
  receiveOnly: true,
  linked: true,
  sendable: true,
};
const chat = {
  accountId: front.accountId,
  chatId: '+51911111111',
  direction: 'inbound',
  content: 'Hola, ¿tienen cita?',
  occurredAt: Date.UTC(2026, 11, 10, 15),
  senderName: 'Cliente de prueba',
  senderHandle: null,
  sendState: null,
};

let accounts: (typeof front)[];
let listRows: (typeof chat)[];
/** The build channel the server is on now; a page read with another one answers 409 (m4). */
let serverChannel: 'dev' | 'prd';
/** The organisation switched WhatsApp off: every page read answers 404 plugin_disabled. */
let pluginOff = false;
/** The page's own send route answers this (item 118 tests). */
let sendAnswer: () => Response | Promise<Response> = () =>
  Response.json({ outcome: 'unknown' }, { status: 202 });
/** While set, conversation-list reads wait for it (item 118 overlap test). */
let holdList: Promise<void> | null = null;
/** While set, account-set reads wait for it (item 118 r2 lifecycle tests). */
let holdAccounts: Promise<void> | null = null;
const api = vi.fn(async (input: string, _init?: RequestInit): Promise<Response> => {
  if (input === '/api/messages/send') return sendAnswer();
  if (input === '/api/plugins/ui-list')
    return Response.json({
      orgId: 'org-a',
      gatewayId: gateway.id,
      buildChannel: 'prd',
      entries: [],
      off: pluginOff ? ['whatsapp'] : [],
    });
  const q = new URL(input, 'https://fixture.invalid').searchParams;
  if (holdAccounts && q.get('view') === 'accounts') {
    await holdAccounts;
    return Response.json({ gateway, catalog: 'ok', accounts });
  }
  if (holdList && q.get('view') === 'conversations') {
    await holdList;
    return Response.json({ gateway, catalog: 'ok', conversations: listRows });
  }
  const view = q.get('view');
  if (q.get('buildChannel') !== serverChannel)
    return Response.json({ code: 'gateway_changed' }, { status: 409 });
  if (pluginOff) return Response.json({ code: 'plugin_disabled' }, { status: 404 });
  if (view === 'accounts') return Response.json({ gateway, catalog: 'ok', accounts });
  if (view === 'conversations')
    return Response.json({ gateway, catalog: 'ok', conversations: listRows });
  if (view === 'thread')
    return Response.json({
      messages: [
        {
          clientId: 'in-1',
          direction: 'inbound',
          content: chat.content,
          occurredAt: chat.occurredAt,
          accountId: front.accountId,
          senderName: chat.senderName,
          sendState: null,
        },
      ],
    });
  throw new Error(`Unexpected request: ${input}`);
});

const gateway = { id: 'gw-prd', channel: 'prd', label: 'Production gateway' };
const devGateway = { id: 'gw-dev', channel: 'dev', label: 'Dev gateway' };
const data = (over: object = {}) => ({
  channel: 'prd',
  gateway,
  selection: { accountId: null, chatId: null },
  ...over,
});

async function settle() {
  for (let i = 0; i < 5; i++) {
    await vi.advanceTimersByTimeAsync(0);
    await tick();
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  pluginNavState.off = [];
  api.mockReset(); // also drops a test's own mockImplementation
  nav.invalidateAll.mockClear();
  serverChannel = 'prd';
  pluginOff = false;
  sendAnswer = () => Response.json({ outcome: 'unknown' }, { status: 202 });
  holdList = null;
  holdAccounts = null;
  watch.opts = null;
  accounts = [front];
  listRows = [chat];
  page.data.activeOrgId = 'org-a';
  Object.assign(page.data.user, { supabaseId: 'profile-a' });
  vi.stubGlobal('fetch', api);
});

afterEach(() => {
  cleanup();
  resetPluginNav();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const status = () => screen.getByTestId('wa-status').textContent?.trim();

describe('WhatsApp page (spec 168 FR-01, FR-08, FR-09)', () => {
  it('with no gateway shows the empty state and makes no data query (SC-01e)', async () => {
    render(WhatsAppPage, { props: { data: data({ gateway: null, channel: 'dev' }) as never } });
    await settle();
    expect(screen.getByTestId('wa-no-gateway').textContent).toContain(m.waChat_noGatewayDev());
    expect(api).not.toHaveBeenCalled();
    expect(watch.opts).toBeNull();
  });

  it('the banner follows the live status: Live, Reconnecting…, then Last updated (T-L1, T-L2, T-L5)', async () => {
    render(WhatsAppPage, { props: { data: data() as never } });
    await settle();
    expect(watch.opts?.fallbackMs).toBe(15000);
    expect(status()).toBe(m.waChat_polling());
    watch.opts!.onStatus!(true);
    await tick();
    expect(status()).toBe(m.waChat_live());
    watch.opts!.onStatus!(false);
    await tick();
    expect(status()).toBe(m.waChat_reconnecting());
    watch.opts!.onRefreshError!(new Error('network'));
    await tick();
    expect(status()).toContain(m.waChat_lastUpdated({ time: '' }).trim());
    // The last list stays on screen.
    expect(screen.getByText('Cliente de prueba')).toBeTruthy();
  });

  it.each([200, 404, 409])(
    'R4 consumes a superseded list response with status %i without acting on it',
    async (httpStatus) => {
      let release!: () => void;
      const slow = new Promise<void>((resolve) => (release = resolve));
      const base = api.getMockImplementation()!;
      let stale: Response | undefined;
      api.mockImplementation(async (input, init) => {
        if (stale || !input.includes('view=conversations')) return base(input, init);
        // An unread body keeps the browser request open, so the page never goes network idle.
        stale = Response.json(
          httpStatus === 200
            ? { gateway, catalog: 'ok', conversations: [{ ...chat, senderName: 'Stale row' }] }
            : { code: httpStatus === 409 ? 'gateway_changed' : 'plugin_disabled' },
          { status: httpStatus },
        );
        await slow;
        return stale;
      });
      render(WhatsAppPage, { props: { data: data() as never } });
      await settle();
      await watch.opts!.refresh();
      release();
      await settle();
      expect(stale?.bodyUsed).toBe(true);
      expect(nav.invalidateAll).not.toHaveBeenCalled();
      expect(screen.queryByText('Stale row')).toBeNull();
      expect(document.getElementById('plugin-off-heading')).toBeNull();
      expect(screen.getByText('Cliente de prueba')).toBeTruthy();
    },
  );

  it('without a profile the banner says it updates every 15 s (T-L3)', async () => {
    Object.assign(page.data.user, { supabaseId: undefined });
    render(WhatsAppPage, { props: { data: data() as never } });
    await settle();
    expect(watch.opts?.profileId).toBeUndefined();
    expect(status()).toBe(m.waChat_polling());
  });

  it('an account the catalog says is not linked shows Account not linked (T-L4)', async () => {
    accounts = [{ ...front, linked: false, sendable: false }];
    render(WhatsAppPage, {
      props: { data: data({ selection: { accountId: front.accountId, chatId: null } }) as never },
    });
    await settle();
    expect(status()).toBe(m.waChat_accountNotLinked());
  });

  it('opening a thread issues only GET requests and shows the sending account (SC-10a)', async () => {
    render(WhatsAppPage, { props: { data: data() as never } });
    await settle();
    await fireEvent.click(screen.getByText('Cliente de prueba').closest('a')!);
    await settle();
    expect(api.mock.calls.some(([url]) => url.includes('view=thread'))).toBe(true);
    expect(api.mock.calls.every(([, init]) => !init?.method || init.method === 'GET')).toBe(true);
    expect(screen.getByTestId('wa-sending-from').textContent).toContain('…663');
  });

  it('New chat with a listed number opens that thread and sends nothing (SC-09b)', async () => {
    render(WhatsAppPage, { props: { data: data() as never } });
    await settle();
    await fireEvent.click(screen.getByRole('button', { name: m.waChat_newChat() }));
    await settle();
    const dialog = screen.getByRole('dialog');
    await fireEvent.input(within(dialog).getByLabelText(m.waChat_numberLabel()), {
      target: { value: '+51 911 111 111' },
    });
    await fireEvent.submit(dialog.querySelector('form')!);
    await settle();
    expect(api.mock.calls.some(([url]) => url.includes('chatId=%2B51911111111'))).toBe(true);
    expect(api.mock.calls.every(([, init]) => !init?.method || init.method === 'GET')).toBe(true);
  });

  it('a number without + shows the international-form error and sends no request (SC-09a)', async () => {
    render(WhatsAppPage, { props: { data: data() as never } });
    await settle();
    await fireEvent.click(screen.getByRole('button', { name: m.waChat_newChat() }));
    await settle();
    const before = api.mock.calls.length;
    const dialog = screen.getByRole('dialog');
    await fireEvent.input(within(dialog).getByLabelText(m.waChat_numberLabel()), {
      target: { value: '911111111' },
    });
    await fireEvent.submit(dialog.querySelector('form')!);
    await settle();
    expect(dialog.textContent).toContain(m.waChat_numberError());
    expect(api.mock.calls.length).toBe(before);
  });

  it.each(['+44 (0)7700 900123', '+51 987 654 321 (casa 2)'])(
    'New chat refuses %s with the international-form error and sends nothing (review M3)',
    async (typed) => {
      render(WhatsAppPage, { props: { data: data() as never } });
      await settle();
      await fireEvent.click(screen.getByRole('button', { name: m.waChat_newChat() }));
      await settle();
      const before = api.mock.calls.length;
      const dialog = screen.getByRole('dialog');
      await fireEvent.input(within(dialog).getByLabelText(m.waChat_numberLabel()), {
        target: { value: typed },
      });
      await fireEvent.submit(dialog.querySelector('form')!);
      await settle();
      expect(dialog.textContent).toContain(m.waChat_numberError());
      expect(api.mock.calls.length).toBe(before);
    },
  );

  it.each([
    ['prd', 'dev'],
    ['dev', 'prd'],
  ] as const)(
    'rendered on %s, a read answered on %s says the gateway changed and reloads (review m4)',
    async (rendered, now) => {
      serverChannel = rendered;
      render(WhatsAppPage, { props: { data: data({ channel: rendered }) as never } });
      await settle();
      expect(api.mock.calls.every(([url]) => url.includes(`buildChannel=${rendered}`))).toBe(true);
      expect(nav.invalidateAll).not.toHaveBeenCalled();
      serverChannel = now;
      await watch.opts!.refresh().catch(() => undefined);
      await settle();
      expect(status()).toBe(m.waChat_gatewayChanged());
      expect(nav.invalidateAll).toHaveBeenCalledTimes(1);
      expect(screen.queryByText('Cliente de prueba')).toBeNull();
    },
  );

  it('a gateway change keeps a half-typed reply when the account and chat are still there (review r2)', async () => {
    const selection = { accountId: front.accountId, chatId: chat.chatId };
    const view = render(WhatsAppPage, { props: { data: data({ selection }) as never } });
    await settle();
    const composer = () => screen.getByLabelText(m.waChat_composerLabel()) as HTMLTextAreaElement;
    await fireEvent.input(composer(), { target: { value: 'Hola, le escribo para' } });
    serverChannel = 'dev';
    await watch.opts!.refresh().catch(() => undefined);
    await settle();
    expect(nav.invalidateAll).toHaveBeenCalledTimes(1);
    // The reload: the load now answers with the new build channel.
    await view.rerender({
      data: data({ channel: 'dev', gateway: devGateway, selection }) as never,
    });
    await settle();
    expect(api.mock.calls.at(-1)![0]).toContain('buildChannel=dev');
    expect(composer().value).toBe('Hola, le escribo para');
    expect(screen.getByTestId('wa-sending-from').textContent).toContain('…663');
  });

  it('WhatsApp switched off while the page is open empties chats and composer without invalidating the page (owner decision OD-2)', async () => {
    const selection = { accountId: front.accountId, chatId: chat.chatId };
    render(WhatsAppPage, { props: { data: data({ selection }) as never } });
    await settle();
    const composer = () => screen.queryByLabelText(m.waChat_composerLabel());
    await fireEvent.input(composer()!, { target: { value: 'half typed' } });
    expect(screen.getAllByText(chat.content).length).toBeGreaterThan(0);
    pluginOff = true;
    await watch.opts!.refresh().catch(() => undefined);
    await settle();
    expect(nav.invalidateAll).not.toHaveBeenCalled();
    expect(composer()).toBeNull();
    expect(screen.queryByText(chat.content)).toBeNull();
  });

  it('a gateway change drops the selection and the draft when the account is gone (review r2)', async () => {
    const selection = { accountId: front.accountId, chatId: chat.chatId };
    const view = render(WhatsAppPage, { props: { data: data({ selection }) as never } });
    await settle();
    await fireEvent.input(screen.getByLabelText(m.waChat_composerLabel()), {
      target: { value: 'Hola' },
    });
    serverChannel = 'dev';
    accounts = [{ ...front, accountId: '51900000111', masked: '…111' }];
    await watch.opts!.refresh().catch(() => undefined);
    await settle();
    await view.rerender({
      data: data({ channel: 'dev', gateway: devGateway, selection }) as never,
    });
    await settle();
    expect(screen.queryByLabelText(m.waChat_composerLabel())).toBeNull();
  });

  it('New chat shows the number it will write to before anything is sent (review r2)', async () => {
    render(WhatsAppPage, { props: { data: data() as never } });
    await settle();
    await fireEvent.click(screen.getByRole('button', { name: m.waChat_newChat() }));
    await settle();
    const before = api.mock.calls.length;
    const dialog = screen.getByRole('dialog');
    // A trunk zero without parentheses is not refused; the page shows what it became.
    await fireEvent.input(within(dialog).getByLabelText(m.waChat_numberLabel()), {
      target: { value: '+44 07700 900123' },
    });
    await fireEvent.submit(dialog.querySelector('form')!);
    await settle();
    expect(screen.getByText(m.waChat_newChatWith({ number: '+4407700900123' }))).toBeTruthy();
    expect(
      api.mock.calls.slice(before).every(([, init]) => !init?.method || init.method === 'GET'),
    ).toBe(true);
  });

  it('an answer for an older scope is discarded (T-L6)', async () => {
    accounts = [front, { ...front, accountId: '51900000111', masked: '…111', personal: false }];
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    api.mockImplementation(async (input: string) => {
      const q = new URL(input, 'https://fixture.invalid').searchParams;
      if (q.get('view') === 'accounts') return Response.json({ gateway, catalog: 'ok', accounts });
      if (q.get('view') === 'conversations' && !q.get('accountId')) {
        await slow;
        return Response.json({
          gateway,
          catalog: 'ok',
          conversations: [{ ...chat, senderName: 'Stale row' }],
        });
      }
      return Response.json({ gateway, catalog: 'ok', conversations: [] });
    });
    render(WhatsAppPage, { props: { data: data() as never } });
    await settle();
    const filter = screen.getByLabelText(m.waChat_accountFilter()) as HTMLSelectElement;
    await fireEvent.change(filter, { target: { value: '51900000111' } });
    await settle();
    release();
    await settle();
    expect(screen.queryByText('Stale row')).toBeNull();
    expect(screen.getByText(m.waChat_noChats())).toBeTruthy();
  });

  it('item 118: after a reload onto DEV the PRD bubble is not shown or re-sent; the unsent draft stays', async () => {
    const selection = { accountId: front.accountId, chatId: chat.chatId };
    const view = render(WhatsAppPage, { props: { data: data({ selection }) as never } });
    await settle();
    const composer = () => screen.getByLabelText(m.waChat_composerLabel()) as HTMLTextAreaElement;
    await fireEvent.input(composer(), { target: { value: 'Enviado en producción' } });
    await fireEvent.submit(screen.getByLabelText(m.waChat_composerLabel()).closest('form')!);
    await settle();
    expect(screen.getByText('Enviado en producción')).toBeTruthy(); // not confirmed (202)
    expect(screen.getByRole('button', { name: m.waChat_sendAgain() })).toBeTruthy();
    await fireEvent.input(composer(), { target: { value: 'Borrador sin enviar' } });
    serverChannel = 'dev';
    await watch.opts!.refresh().catch(() => undefined);
    await settle();
    await view.rerender({
      data: data({ channel: 'dev', gateway: devGateway, selection }) as never,
    });
    await settle();
    expect(screen.queryByText('Enviado en producción')).toBeNull();
    expect(screen.queryByRole('button', { name: m.waChat_sendAgain() })).toBeNull();
    expect(composer().value).toBe('Borrador sin enviar');
    const posts = api.mock.calls.filter(([url]) => url === '/api/messages/send');
    expect(posts).toHaveLength(1);
    expect(JSON.parse(String(posts[0][1]?.body))).toMatchObject({
      buildChannel: 'prd',
      gatewayId: 'gw-prd',
    });
  });

  it('item 118: Off arriving while a list answer is in flight leaves no chats and no timer behind', async () => {
    const selection = { accountId: front.accountId, chatId: chat.chatId };
    render(WhatsAppPage, { props: { data: data({ selection }) as never } });
    await settle();
    let release!: () => void;
    holdList = new Promise<void>((resolve) => (release = resolve));
    void watch.opts!.refresh().catch(() => undefined); // the list read now waits
    await settle();
    sendAnswer = () => Response.json({ code: 'plugin_disabled' }, { status: 404 });
    await fireEvent.input(screen.getByLabelText(m.waChat_composerLabel()), {
      target: { value: 'hola' },
    });
    await fireEvent.submit(screen.getByLabelText(m.waChat_composerLabel()).closest('form')!);
    await settle();
    expect(nav.invalidateAll).not.toHaveBeenCalled();
    release(); // the older successful answer arrives after Off
    await settle();
    expect(screen.queryByText('Cliente de prueba')).toBeNull();
    expect(screen.queryByLabelText(m.waChat_composerLabel())).toBeNull();
    const reads = api.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10_000); // no pending poll re-armed after Off
    expect(api.mock.calls.length).toBe(reads);
  });

  it('item 118 r2: an account-set answer landing after teardown commits nothing and starts no reads', async () => {
    let release!: () => void;
    holdAccounts = new Promise<void>((resolve) => (release = resolve));
    const selection = { accountId: front.accountId, chatId: chat.chatId };
    const view = render(WhatsAppPage, { props: { data: data({ selection }) as never } });
    await settle();
    expect(api).toHaveBeenCalledTimes(1); // the account set only
    view.unmount();
    release();
    await settle();
    expect(api).toHaveBeenCalledTimes(1); // no list or thread read after teardown
  });

  it('item 118 r2: an account-set answer landing after Off commits nothing and starts no reads', async () => {
    let release!: () => void;
    holdAccounts = new Promise<void>((resolve) => (release = resolve));
    const selection = { accountId: front.accountId, chatId: chat.chatId };
    render(WhatsAppPage, { props: { data: data({ selection }) as never } });
    await settle();
    pluginOff = true;
    await watch.opts!.refresh().catch(() => undefined);
    await settle();
    expect(nav.invalidateAll).not.toHaveBeenCalled();
    const reads = api.mock.calls.length;
    pluginOff = false; // the older account answer is a success
    release();
    await settle();
    expect(api.mock.calls.length).toBe(reads);
    expect(screen.queryByText(chat.senderName)).toBeNull();
    expect(screen.queryByLabelText(m.waChat_composerLabel())).toBeNull();
  });

  it('ignores the previous gateway’s delayed send refusal when the gateway changes within PRD', async () => {
    const selection = { accountId: front.accountId, chatId: chat.chatId };
    let finishSend!: (response: Response) => void;
    sendAnswer = () => new Promise((resolve) => (finishSend = resolve));
    const view = render(WhatsAppPage, { props: { data: data({ selection }) as never } });
    await settle();
    const composer = () => screen.getByLabelText(m.waChat_composerLabel()) as HTMLTextAreaElement;
    await fireEvent.input(composer(), { target: { value: 'Old gateway message' } });
    await fireEvent.submit(composer().closest('form')!);
    await settle();

    const nextGateway = { ...gateway, id: 'gw-prd-replacement' };
    await view.rerender({ data: data({ gateway: nextGateway, selection }) as never });
    await settle();
    await fireEvent.input(composer(), { target: { value: 'New gateway draft' } });
    finishSend(Response.json({ code: 'plugin_disabled' }, { status: 404 }));
    await settle();
    expect(nav.invalidateAll).not.toHaveBeenCalled();
    expect(composer().value).toBe('New gateway draft');
    expect(screen.queryByText('Old gateway message')).toBeNull();
  });

  it('ignores an old thread Off response while the replacement gateway’s accounts are loading', async () => {
    const selection = { accountId: front.accountId, chatId: chat.chatId };
    const view = render(WhatsAppPage, { props: { data: data({ selection }) as never } });
    await settle();
    let finishThread!: (response: Response) => void;
    api.mockImplementationOnce(async () =>
      Response.json({ gateway, catalog: 'ok', conversations: listRows }),
    );
    api.mockImplementationOnce(() => new Promise((resolve) => (finishThread = resolve)));
    void watch.opts!.refresh().catch(() => undefined);
    await settle();

    let finishAccounts!: () => void;
    holdAccounts = new Promise((resolve) => (finishAccounts = resolve));
    serverChannel = 'dev';
    await view.rerender({
      data: data({ channel: 'dev', gateway: devGateway, selection }) as never,
    });
    await settle();
    finishThread(Response.json({ code: 'plugin_disabled' }, { status: 404 }));
    await settle();
    finishAccounts();
    await settle();
    expect(nav.invalidateAll).not.toHaveBeenCalled();
    expect(screen.getByLabelText(m.waChat_composerLabel())).toBeTruthy();
  });

  it('a delayed Off joins the gateway reload without stranding the next view', async () => {
    const selection = { accountId: front.accountId, chatId: chat.chatId };
    let finishReload!: () => void;
    nav.invalidateAll.mockImplementationOnce(
      () => new Promise((resolve) => (finishReload = resolve)),
    );
    let finishSend!: (response: Response) => void;
    sendAnswer = () => new Promise((resolve) => (finishSend = resolve));
    const view = render(WhatsAppPage, { props: { data: data({ selection }) as never } });
    await settle();
    const composer = () => screen.getByLabelText(m.waChat_composerLabel()) as HTMLTextAreaElement;
    await fireEvent.input(composer(), { target: { value: 'Pending old send' } });
    await fireEvent.submit(composer().closest('form')!);
    await settle();

    serverChannel = 'dev';
    await watch.opts!.refresh().catch(() => undefined);
    expect(nav.invalidateAll).toHaveBeenCalledTimes(1);
    finishSend(Response.json({ code: 'plugin_disabled' }, { status: 404 }));
    await view.rerender({
      data: data({ channel: 'dev', gateway: devGateway, selection }) as never,
    });
    finishReload();
    await settle();
    expect(nav.invalidateAll).toHaveBeenCalledTimes(1);
    await fireEvent.input(composer(), { target: { value: 'Send on DEV' } });
    sendAnswer = () => Response.json({ outcome: 'accepted' });
    await fireEvent.submit(composer().closest('form')!);
    await settle();
    const posts = api.mock.calls.filter(([url]) => url === '/api/messages/send');
    expect(posts).toHaveLength(2);
    expect(JSON.parse(String(posts[1][1]?.body))).toMatchObject({
      buildChannel: 'dev',
      gatewayId: 'gw-dev',
    });
  });

  it('item 118 r2: a superseded read that answers a control status does not act on the page', async () => {
    const other = { ...front, accountId: '51900000111', masked: '…111', personal: false };
    accounts = [front, other];
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    api.mockImplementation(async (input: string) => {
      const q = new URL(input, 'https://fixture.invalid').searchParams;
      if (q.get('view') === 'accounts') return Response.json({ gateway, catalog: 'ok', accounts });
      if (q.get('view') === 'conversations' && !q.get('accountId')) {
        await slow; // the all-accounts read, answered only after the filter moved
        return Response.json({ code: 'gateway_changed' }, { status: 409 });
      }
      return Response.json({ gateway, catalog: 'ok', conversations: [] });
    });
    render(WhatsAppPage, { props: { data: data() as never } });
    await settle();
    const filter = screen.getByLabelText(m.waChat_accountFilter()) as HTMLSelectElement;
    await fireEvent.change(filter, { target: { value: other.accountId } });
    await settle();
    release();
    await settle();
    expect(nav.invalidateAll).not.toHaveBeenCalled();
    expect(screen.queryByText(m.waChat_gatewayChanged())).toBeNull();
    expect(screen.getByText(m.waChat_noChats())).toBeTruthy();
  });
});

describe('T029 native send receipts', () => {
  it.each([
    ['hint first', 200, { outcome: 'accepted' }, 'Sent'],
    ['hint first', 422, { code: 'refused', reason: 'invalid' }, 'Not sent'],
    ['hint first', 202, { outcome: 'unknown' }, 'Unknown'],
    ['404 first', 200, { outcome: 'accepted' }, 'Sent'],
    ['404 first', 422, { code: 'refused', reason: 'invalid' }, 'Not sent'],
    ['404 first', 202, { outcome: 'unknown' }, 'Unknown'],
    ['404 first then On', 200, { outcome: 'accepted' }, 'Sent'],
  ] as const)('settles once with %s and HTTP %d', async (order, httpStatus, result, label) => {
    seedPluginNav({ orgId: 'org-a', gatewayId: gateway.id, buildChannel: 'prd' }, [], {
      crmView: true,
      simulation: false,
    });
    let release!: (response: Response) => void;
    sendAnswer = () =>
      new Promise((resolve) => {
        release = resolve;
      });
    const selection = { accountId: front.accountId, chatId: chat.chatId };
    render(WhatsAppPage, { props: { data: data({ selection }) as never } });
    await settle();
    const field = screen.getByLabelText(m.waChat_composerLabel());
    await fireEvent.input(field, { target: { value: 'Synthetic held reply' } });
    await fireEvent.submit(field.closest('form')!);
    await settle();
    expect(api.mock.calls.some(([input]) => input === '/api/messages/send')).toBe(true);
    if (order.startsWith('404')) {
      pluginOff = true;
      await watch.opts!.refresh();
      await settle();
      expect(pluginNavState.off).toEqual(['whatsapp']);
    } else pluginNavState.off = ['whatsapp'];
    await settle();
    expect(screen.queryByLabelText(m.waChat_composerLabel())).toBeNull();
    if (order.endsWith('then On')) {
      pluginOff = false;
      pluginNavState.off = [];
      await settle();
    }
    release(Response.json(result, { status: httpStatus }));
    await settle();
    expect(screen.getAllByText(new RegExp(`^${label}`))).toHaveLength(1);
    expect(screen.queryByText('Synthetic held reply')).toBeNull();
    if (order.endsWith('then On')) {
      await fireEvent.click(screen.getByText(chat.senderName));
      await settle();
      expect((screen.getByLabelText(m.waChat_composerLabel()) as HTMLTextAreaElement).value).toBe(
        '',
      );
    }
    expect(nav.invalidateAll).not.toHaveBeenCalled();
    page.data.activeOrgId = 'org-b';
    await settle();
    expect(screen.queryByText(new RegExp(`^${label}`))).toBeNull();
  });
});

it('M7 keeps the native WhatsApp composer when only Ads is Off', async () => {
  seedPluginNav(
    { orgId: 'org-a', buildChannel: 'prd', gatewayId: gateway.id },
    [],
    {
      crmView: true,
      simulation: false,
    },
    { ads: false },
  );
  render(WhatsAppPage, {
    props: {
      data: data({ selection: { accountId: front.accountId, chatId: chat.chatId } }) as never,
    },
  });
  await settle();
  expect(screen.getByLabelText(m.waChat_composerLabel())).toBeTruthy();
});
