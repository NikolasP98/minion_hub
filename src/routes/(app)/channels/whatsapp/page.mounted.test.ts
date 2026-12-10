// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/svelte';
import { tick } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as m from '$lib/paraglide/messages';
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
const api = vi.fn(async (input: string, _init?: RequestInit): Promise<Response> => {
  const q = new URL(input, 'https://fixture.invalid').searchParams;
  const view = q.get('view');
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

const gateway = { channel: 'prd', label: 'Production gateway' };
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
  api.mockClear();
  watch.opts = null;
  accounts = [front];
  listRows = [chat];
  page.data.activeOrgId = 'org-a';
  Object.assign(page.data.user, { supabaseId: 'profile-a' });
  vi.stubGlobal('fetch', api);
});

afterEach(() => {
  cleanup();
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
});
