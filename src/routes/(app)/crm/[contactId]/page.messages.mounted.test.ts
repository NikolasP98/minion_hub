// @vitest-environment happy-dom
import { cleanup, render, screen } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';
import { contactData } from '$lib/stories/Layouts/_fixtures/crm-contact';
import type { MessageCommittedEvent, OrgRealtimeStatus } from '$lib/realtime/org-events';
import PageBody from './PageBody.svelte';

const realtime = vi.hoisted(() => ({
  committed: (_event: unknown) => {},
  subscribed: (_status: unknown) => {},
  join: vi.fn(),
  leave: vi.fn(),
  invalidate: vi.fn<(resource: string) => Promise<void>>(),
}));
vi.mock('@sentry/sveltekit', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock('$app/state', () => import('../../../../../tests/fixtures/pending-submission/page.svelte'));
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
    event: (payload: MessageCommittedEvent) => void,
    status: (state: OrgRealtimeStatus) => void,
  ) => {
    realtime.join(orgId);
    realtime.committed = (payload) => event(payload as MessageCommittedEvent);
    realtime.subscribed = (state) => status(state as OrgRealtimeStatus);
    return realtime.leave;
  },
}));
vi.mock('$lib/access/can.svelte', () => ({
  canAct: () => true,
  canViewPath: () => true,
  hasFeature: () => true,
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('reloads the authorized CRM timeline and paints one WhatsApp bubble per committed row', async () => {
  vi.useFakeTimers();
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({})),
  );
  const view = render(PageBody, { data: contactData });
  expect(realtime.join).toHaveBeenCalledWith('org-a');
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
  realtime.committed({ channel: 'whatsapp', chatId: 'unrelated-peer' });
  await vi.advanceTimersByTimeAsync(150);
  expect(realtime.invalidate).not.toHaveBeenCalled();
  const event = { channel: 'whatsapp', chatId: '51900000128' };
  realtime.committed(event);
  realtime.committed(event);
  await vi.advanceTimersByTimeAsync(150);

  expect(realtime.invalidate.mock.calls).toEqual([['crm:contact']]);
  expect(screen.getAllByText(body)).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(5 * 60_000);
  expect(realtime.invalidate).toHaveBeenCalledTimes(1);
  view.unmount();
  expect(realtime.leave).toHaveBeenCalledOnce();
});
