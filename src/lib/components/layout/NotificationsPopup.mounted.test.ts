// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { createRawSnippet, flushSync } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('$app/environment', () => ({ browser: true, dev: false, building: false }));
vi.mock('$lib/access/can.svelte', () => ({ canClient: () => false, canViewPath: () => false }));
vi.mock('$lib/navigation', () => ({ afterNavigate: () => {} }));
const pulseItems = vi.hoisted(() => [] as { id: string; title: string; revision: number }[]);
vi.mock('$lib/state/features/pulse.svelte', () => ({
  pulse: {
    items: pulseItems,
    receipt: () => undefined,
    receipts: [],
    pendingCount: 0,
    error: null,
    recovery: null,
    syncScope: () => {},
    beginCountRead: () => () => {},
  },
}));

import * as m from '$lib/paraglide/messages';
import { notifications, refreshNotifications } from '$lib/state/features/notifications.svelte';
import { pluginNavState, resetPluginNav, seedPluginNav } from '$lib/state/plugin-nav.svelte';
import { toaster } from '$lib/state/ui/toast.svelte';
import NotificationsPopup from './NotificationsPopup.svelte';

const row = (kind: string, title: string) => ({
  id: title,
  kind,
  title,
  severity: 'critical',
  href: '/x',
  createdAt: new Date().toISOString(),
  readAt: null as string | null,
});
const audience = { crmView: true, simulation: false };
/** What the server holds. It answers like the real filter, from its own switch. */
let server: { rows: ReturnType<typeof row>[]; off: boolean; feedDown: boolean };
let holdFeed: Promise<void> | undefined;
const visible = () => server.rows.filter((r) => !server.off || !r.kind.includes('whatsapp'));

function setSwitch(off: boolean) {
  server.off = off;
  pluginNavState.off = off ? ['whatsapp'] : [];
  flushSync();
}
/** The other build channel, whose switch cannot be read yet. */
function toUnknownChannel() {
  seedPluginNav({ orgId: 'org-1', buildChannel: 'dev', gatewayId: null }, null, audience);
  flushSync();
}
const unreadShown = (title: string) =>
  screen.getByText(title).closest('a')?.classList.contains('bg-accent-soft');
const toasts = () => toaster.getVisibleToasts().map((toast) => toast.title);

beforeEach(() => {
  server = {
    rows: [row('channel.whatsapp_logged_out', 'wa'), row('stock.low', 'stock')],
    off: false,
    feedDown: false,
  };
  holdFeed = undefined;
  // Both rows are already counted, so the first refresh announces nothing.
  notifications.inboxUnreadCount = 2;
  seedPluginNav({ orgId: 'org-1', buildChannel: 'prd', gatewayId: 'gw-1' }, [], audience);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url === '/api/inbox/read-all')
        for (const r of visible()) r.readAt = new Date().toISOString();
      if (url === '/api/shell/counts')
        return Response.json({ inbox: visible().filter((r) => !r.readAt).length });
      if (url.startsWith('/api/inbox?')) {
        if (server.feedDown) return new Response(null, { status: 500 });
        const items = structuredClone(visible());
        await holdFeed;
        return Response.json({ items });
      }
      return Response.json({});
    }),
  );
});
afterEach(() => {
  cleanup();
  for (const toast of toaster.getVisibleToasts()) toaster.remove(toast.id);
  resetPluginNav();
  pulseItems.length = 0;
  vi.unstubAllGlobals();
});

const mount = (open: boolean) =>
  render(NotificationsPopup, {
    open,
    trigger: createRawSnippet(() => ({ render: () => '<span>bell</span>' })),
  });

it('shows no WhatsApp toast that arrives after the switch goes off, and closes one on screen', async () => {
  mount(false);
  await refreshNotifications();
  server.rows.unshift(row('channel.whatsapp_claim_refused', 'on screen'));
  await refreshNotifications();
  await waitFor(() => expect(toasts()).toEqual(['on screen']));

  let release!: () => void;
  holdFeed = new Promise((resolve) => (release = resolve));
  server.rows.unshift(row('channel.whatsapp_claim_refused', 'late'));
  await refreshNotifications();
  setSwitch(true);
  expect(toasts()).toEqual([]);
  release();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(toasts()).toEqual([]);
  expect(notifications.inboxUnreadCount).toBe(1);
});

it('off, read all, on: the hidden alert comes back unread', async () => {
  mount(true);
  await waitFor(() => expect(unreadShown('wa')).toBe(true));
  setSwitch(true);
  expect(screen.queryAllByText('wa').length).toBe(0);
  await waitFor(() => expect(notifications.inboxUnreadCount).toBe(1));
  await fireEvent.click(screen.getByRole('button', { name: m.inbox_markAllRead() }));
  await waitFor(() => expect(unreadShown('stock')).toBe(false));

  setSwitch(false);
  await waitFor(() => expect(unreadShown('wa')).toBe(true));
  await waitFor(() => expect(notifications.inboxUnreadCount).toBe(1));
  expect(toasts()).toEqual([]);
});

it('a feed that cannot load says so and loads again after the next count', async () => {
  server.feedDown = true;
  mount(true);
  await screen.findByText(m.common_error());
  expect(screen.queryAllByText(m.inbox_allCaughtUp()).length).toBe(0);
  server.feedDown = false;
  await new Promise((resolve) => setTimeout(resolve, 2));
  await refreshNotifications();
  await waitFor(() => expect(unreadShown('wa')).toBe(true));
});

it('shows the inbox error next to a filled Pulse section', async () => {
  pulseItems.push({ id: 'p1', title: 'proposal', revision: 1 });
  server.feedDown = true;
  mount(true);
  await screen.findByText('proposal');
  await screen.findByText(m.common_error());
  server.feedDown = false;
  await fireEvent.click(screen.getByRole('button', { name: m.common_retry() }));
  await waitFor(() => expect(unreadShown('wa')).toBe(true));
  expect(screen.queryAllByText(m.common_error()).length).toBe(0);
});

it('keeps an alert hidden by Off away while the switch is unknown in the same view', async () => {
  mount(true);
  await waitFor(() => expect(unreadShown('wa')).toBe(true));
  server.feedDown = true;
  setSwitch(true);
  pluginNavState.off = null;
  flushSync();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(screen.queryAllByText('wa').length).toBe(0);
  expect(unreadShown('stock')).toBe(true);
});

it('drops the rows of the old view when the build channel changes', async () => {
  mount(true);
  await waitFor(() => expect(unreadShown('wa')).toBe(true));
  server.feedDown = true;
  setSwitch(true);
  toUnknownChannel();
  await screen.findByText(m.common_error());
  expect(screen.queryAllByText('wa').length).toBe(0);
  expect(screen.queryAllByText('stock').length).toBe(0);
});

it('shows no toast that started in the old view, and closes one on screen', async () => {
  mount(false);
  await refreshNotifications();
  server.rows.unshift(row('stock.low', 'on screen'));
  await refreshNotifications();
  await waitFor(() => expect(toasts()).toEqual(['on screen']));

  let release!: () => void;
  holdFeed = new Promise((resolve) => (release = resolve));
  server.rows.unshift(row('channel.whatsapp_claim_refused', 'late'));
  await refreshNotifications();
  setSwitch(true);
  toUnknownChannel();
  release();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(toasts()).toEqual([]);
});
