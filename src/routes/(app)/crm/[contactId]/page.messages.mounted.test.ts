// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { tick } from 'svelte';
import { afterEach, expect, it, vi } from 'vitest';
import { contactData } from '$lib/stories/Layouts/_fixtures/crm-contact';
import type { OrgRealtimeStatus } from '$lib/realtime/org-events';
import { page } from '../../../../../tests/fixtures/pending-submission/page.svelte';
import PageBody from './PageBody.svelte';
import { pluginNavState, resetPluginNav, seedPluginNav } from '$lib/state/plugin-nav.svelte';
import * as m from '$lib/paraglide/messages';

const realtime = vi.hoisted(() => ({
  committed: () => {},
  subscribed: (_status: unknown) => {},
  join: vi.fn(),
  leave: vi.fn(),
  invalidate: vi.fn<(resource: string) => Promise<void>>(),
}));
vi.mock('@sentry/sveltekit', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock('$app/state', () => import('../../../../../tests/fixtures/pending-submission/page.svelte'));
vi.mock('$app/environment', () => ({ browser: true, dev: true, building: false, version: 'test' }));
vi.mock('$app/navigation', () => ({
  invalidate: realtime.invalidate,
  goto: vi.fn(),
  afterNavigate: vi.fn(),
}));
vi.mock('$lib/attachments/upload', async (original) => ({
  ...(await original<typeof import('$lib/attachments/upload')>()),
  listAttachments: async () => [],
  listTrashedAttachments: async () => [],
}));
vi.mock('$lib/realtime/org-events', () => ({
  subscribeMessageCommitted: (
    orgId: string,
    profileId: string,
    event: () => void,
    status: (state: OrgRealtimeStatus) => void,
  ) => {
    realtime.join(orgId, profileId);
    realtime.committed = event;
    realtime.subscribed = (state) => status(state as OrgRealtimeStatus);
    return realtime.leave;
  },
  subscribeModulesChanged: () => () => {},
}));
vi.mock('$lib/access/can.svelte', () => ({
  canAct: () => true,
  canViewPath: () => true,
  hasFeature: () => true,
}));

afterEach(() => {
  cleanup();
  resetPluginNav();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('reloads the authorized CRM timeline and paints one WhatsApp bubble per committed row', async () => {
  vi.useFakeTimers();
  Object.assign(page.data.user, { supabaseId: 'profile-a' });
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({})),
  );
  const view = render(PageBody, { data: contactData });
  expect(realtime.join).toHaveBeenCalledWith('org-a', 'profile-a');
  realtime.subscribed('SUBSCRIBED');
  await vi.advanceTimersByTimeAsync(150);
  realtime.invalidate.mockClear();

  const body = 'Committed WhatsApp reply from the contact load';
  realtime.invalidate.mockImplementation(async () => {
    await view.rerender({
      data: {
        ...contactData,
        timeline: [
          {
            kind: 'message',
            channel: 'whatsapp',
            direction: 'in',
            body,
            source_id: 'new-fixture-row',
            client_id: 'new-fixture-client',
            occurred_at: '2026-12-08T13:00:00.000Z',
          },
          ...contactData.timeline,
        ],
      },
    });
  });
  realtime.committed();
  realtime.committed();
  await vi.advanceTimersByTimeAsync(150);

  expect(realtime.invalidate.mock.calls).toEqual([['crm:contact']]);
  expect(screen.getAllByText(body)).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(5 * 60_000);
  expect(realtime.invalidate).toHaveBeenCalledTimes(1);
  view.unmount();
  expect(realtime.leave).toHaveBeenCalledOnce();
});

it('keeps authorized WhatsApp history while withdrawing the composer and settling a held send', async () => {
  pluginNavState.off = [];
  let release!: (response: Response) => void;
  const held = new Promise<Response>((resolve) => {
    release = resolve;
  });
  const fetch = vi.fn(async (url: string) => (url.endsWith('/message') ? held : Response.json({})));
  vi.stubGlobal('fetch', fetch);
  const before = 'Read-only synthetic history';
  const timeline = [
    {
      kind: 'message',
      channel: 'whatsapp',
      direction: 'in',
      body: before,
      source_id: 'fixture-history',
      occurred_at: '2026-12-08T13:00:00.000Z',
    },
    ...contactData.timeline,
  ];
  const view = render(PageBody, { data: { ...contactData, timeline } });
  await fireEvent.input(screen.getByPlaceholderText(m.crm_message_placeholder()), {
    target: { value: 'held reply' },
  });
  await fireEvent.click(screen.getByRole('button', { name: m.crm_send() }));
  expect(fetch.mock.calls.some(([input]) => input.endsWith('/message'))).toBe(true);
  pluginNavState.off = ['whatsapp'];
  await tick();
  expect(screen.queryByPlaceholderText(m.crm_message_placeholder())).toBeNull();
  expect(
    view.container.querySelector('[data-plugin-record="message-history"]')?.textContent,
  ).toContain(before);
  release(Response.json({ outcome: 'unknown' }, { status: 202 }));
  await waitFor(() =>
    expect(screen.getAllByText('Unknown: check the conversation later')).toHaveLength(1),
  );
  pluginNavState.off = [];
});

it('withdraws a WhatsApp identity from Details while keeping the Identities record', async () => {
  const address = '12025550100@s.whatsapp.net';
  const identities = contactData.identities.map((identity) => ({
    ...identity,
    externalId: address,
  }));
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({})),
  );
  pluginNavState.off = [];
  try {
    render(PageBody, { data: { ...contactData, identities } });
    const detailsValue = () =>
      screen
        .queryAllByText(address, { exact: true })
        .find((node) => !node.closest('[data-plugin-record="contact-identities"]'));
    expect(detailsValue()).toBeTruthy();
    pluginNavState.off = ['whatsapp'];
    await tick();
    expect(detailsValue()).toBeUndefined();
  } finally {
    pluginNavState.off = [];
  }
});

it('shows the admitted CRM receipt once when a separate send returns Off before the hint', async () => {
  page.data.activeOrgId = 'org-a';
  seedPluginNav({ orgId: 'org-a', gatewayId: 'fixture-dev', buildChannel: 'dev' }, [], {
    crmView: true,
    simulation: false,
  });
  let finish!: (response: Response) => void;
  const held = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  let posts = 0;
  const fetch = vi.fn(async (url: string) => {
    if (url.endsWith('/message')) {
      if (++posts === 1) return held;
      return Response.json({ code: 'plugin_disabled' }, { status: 404 });
    }
    if (url === '/api/plugins/ui-list')
      return Response.json({
        orgId: 'org-a',
        gatewayId: 'fixture-dev',
        buildChannel: 'dev',
        off: ['whatsapp'],
        entries: [],
      });
    return Response.json({});
  });
  vi.stubGlobal('fetch', fetch);
  render(PageBody, { data: contactData });
  for (const text of ['Synthetic admitted send', 'Synthetic unadmitted send']) {
    await fireEvent.input(screen.getByPlaceholderText(m.crm_message_placeholder()), {
      target: { value: text },
    });
    await fireEvent.click(screen.getByRole('button', { name: m.crm_send() }));
  }
  await waitFor(() => expect(pluginNavState.off).toEqual(['whatsapp']));
  expect(screen.queryByPlaceholderText(m.crm_message_placeholder())).toBeNull();
  finish(Response.json({ outcome: 'accepted', recorded: false }));
  await waitFor(() => expect(screen.getAllByText('Sent')).toHaveLength(1));
  expect(screen.queryByText('Synthetic admitted send')).toBeNull();
  expect(screen.queryByText('Synthetic unadmitted send')).toBeNull();
  pluginNavState.off = [];
  await tick();
  expect(
    (screen.getByPlaceholderText(m.crm_message_placeholder()) as HTMLTextAreaElement).value,
  ).toBe('');
  expect(posts).toBe(2);
});
