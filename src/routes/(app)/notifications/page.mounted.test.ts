// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { flushSync } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('$app/environment', () => ({ browser: true, dev: false, building: false }));

import * as m from '$lib/paraglide/messages';
import { resetPluginNav, seedPluginNav } from '$lib/state/plugin-nav.svelte';
import NotificationsPage from './+page.svelte';

const row = (title: string) => ({
  id: title,
  scope: 'org',
  kind: 'stock.low',
  severity: 'warning',
  title,
  body: null,
  href: '/x',
  createdAt: new Date().toISOString(),
  resolvedAt: null,
  readAt: null,
  dismissedAt: null,
});
const toOrg = (orgId: string) => {
  seedPluginNav({ orgId, buildChannel: 'prd', gatewayId: 'gw-shared' }, [], {
    crmView: true,
    simulation: false,
  });
  flushSync();
};
const mount = (data: object) =>
  render(NotificationsPage, {
    data: {
      requests: [],
      pulseProposals: [],
      inboxItems: [],
      inboxFailed: false,
      ...data,
    } as never,
  });
const feed = vi.fn<() => Promise<Response>>();
const shown = (title: string) => screen.queryAllByText(title).length;

beforeEach(() => {
  feed.mockReset();
  vi.stubGlobal('fetch', (url: string) =>
    url.startsWith('/api/inbox?') ? feed() : Promise.resolve(Response.json({})),
  );
  toOrg('org-1');
});
afterEach(() => {
  cleanup();
  resetPluginNav();
  vi.unstubAllGlobals();
});

it('an organization change replaces the rows and ignores an answer from the old one', async () => {
  mount({ inboxItems: [row('old org')] });
  let answerOld!: (response: Response) => void;
  feed.mockReturnValueOnce(new Promise((resolve) => (answerOld = resolve)));
  await fireEvent.click(screen.getByRole('button', { name: m.inbox_markAllRead() }));
  await waitFor(() => expect(feed).toHaveBeenCalledTimes(1));

  feed.mockResolvedValueOnce(Response.json({ items: [row('new org')] }));
  toOrg('org-2');
  expect(shown('old org')).toBe(0);
  await waitFor(() => expect(shown('new org')).toBe(1));
  answerOld(Response.json({ items: [row('old org')] }));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect([shown('old org'), shown('new org')]).toEqual([0, 1]);
});

it('a failed first read shows the inbox error with the other sections, and Retry loads it', async () => {
  mount({
    inboxFailed: true,
    requests: [{ id: 'j1', email: 'a@example.invalid', message: null, createdAt: Date.now() }],
  });
  expect(shown('a@example.invalid')).toBe(1);
  expect(shown(m.common_error())).toBe(1);
  feed.mockResolvedValueOnce(Response.json({ items: [row('back')] }));
  await fireEvent.click(screen.getByRole('button', { name: m.common_retry() }));
  await waitFor(() => expect(shown('back')).toBe(1));
});
