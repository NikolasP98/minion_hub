// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import PageBody from './PageBody.svelte';
import * as m from '$lib/paraglide/messages';
import { contactData, contactId } from '$lib/stories/Layouts/_fixtures/crm-contact';

vi.mock('@sentry/sveltekit', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock(
  '$app/state',
  async () => import('../../../../../tests/fixtures/pending-submission/page.svelte'),
);
vi.mock('$app/navigation', () => ({ invalidate: vi.fn(), goto: vi.fn(), afterNavigate: vi.fn() }));
// Sections unrelated to guardians reach the network or Supabase realtime.
vi.mock('$lib/attachments/upload', async (original) => ({
  ...(await original<typeof import('$lib/attachments/upload')>()),
  listAttachments: async () => [],
  listTrashedAttachments: async () => [],
}));
vi.mock('$lib/realtime/org-events', async (original) => ({
  ...(await original<typeof import('$lib/realtime/org-events')>()),
  subscribeOrgBroadcast: () => () => {},
  subscribeMessageCommitted: () => () => {},
}));
vi.mock('$lib/access/can.svelte', () => ({
  canAct: () => true,
  canViewPath: () => true,
  hasFeature: () => true,
}));

const CANDIDATES_URL = `/api/crm/contacts/${contactId}/guardians?candidates=1`;
const fetchMock = vi.fn();
const candidateCalls = () => fetchMock.mock.calls.filter(([url]) => String(url) === CANDIDATES_URL);

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockImplementation(async (url: unknown) =>
    String(url) === CANDIDATES_URL
      ? new Response(
          JSON.stringify({
            candidates: [
              { id: 'adult-1', displayName: 'Rosa Quispe', dob: '1980-04-12' },
              { id: 'adult-2', displayName: 'Marco Quispe', dob: null },
            ],
          }),
          { headers: { 'content-type': 'application/json' } },
        )
      : new Response('{}', { headers: { 'content-type': 'application/json' } }),
  );
});
afterEach(() => {
  cleanup();
  fetchMock.mockReset();
  vi.unstubAllGlobals();
});

function guardianSelect(): HTMLSelectElement {
  return screen.getByRole('option', { name: m.crm_guardian_choose() }).closest('select')!;
}

it('loads adult contacts only when the guardian picker is used, once', async () => {
  render(PageBody, { data: contactData });
  expect(candidateCalls()).toHaveLength(0);
  expect(screen.queryByRole('option', { name: /Rosa Quispe/ })).toBeNull();

  await fireEvent.focus(guardianSelect());
  await waitFor(() => expect(screen.getByRole('option', { name: /Rosa Quispe/ })).toBeTruthy());
  // A masked caller's candidate (dob null) shows the name alone.
  expect(screen.getByRole('option', { name: 'Marco Quispe' })).toBeTruthy();

  await fireEvent.pointerEnter(guardianSelect());
  await fireEvent.focus(guardianSelect());
  expect(candidateCalls()).toHaveLength(1);
});
