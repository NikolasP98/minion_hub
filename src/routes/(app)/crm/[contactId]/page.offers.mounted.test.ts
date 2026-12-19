// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { tick } from 'svelte';
import * as m from '$lib/paraglide/messages';
import { contactData, contactId } from '$lib/stories/Layouts/_fixtures/crm-contact';
import { formatMoney } from '$lib/utils/format';
import { invalidate } from '$app/navigation';
import { page } from '$app/state';
import PageBody from './PageBody.svelte';

vi.mock('@sentry/sveltekit', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock(
  '$app/state',
  async () => import('../../../../../tests/fixtures/pending-submission/page.svelte'),
);
vi.mock('$app/navigation', () => ({ invalidate: vi.fn(), goto: vi.fn(), afterNavigate: vi.fn() }));
vi.mock('$lib/attachments/upload', async (load) => ({
  ...(await load<typeof import('$lib/attachments/upload')>()),
  listAttachments: async () => [],
  listTrashedAttachments: async () => [],
}));
const realtime = vi.hoisted(() => ({
  modulesChanged: [] as Array<{ orgId: string; profileId: string; handler: () => void }>,
}));
vi.mock('$lib/realtime/org-events', async (load) => ({
  ...(await load<typeof import('$lib/realtime/org-events')>()),
  subscribeMessageCommitted: () => () => {},
  subscribeModulesChanged: (orgId: string, profileId: string, handler: () => void) => {
    const entry = { orgId, profileId, handler };
    realtime.modulesChanged.push(entry);
    return () => realtime.modulesChanged.splice(realtime.modulesChanged.indexOf(entry), 1);
  },
}));
vi.mock('$lib/access/can.svelte', () => ({
  canAct: () => true,
  canViewPath: () => true,
  hasFeature: () => true,
}));

const endpoint = `/api/pos/contacts/${contactId}/next-offers`;
const fetchFixture = vi.fn();
const offerCalls = () =>
  fetchFixture.mock.calls.filter(([url]) => String(url).includes('/next-offers'));

beforeEach(() => {
  vi.stubGlobal('fetch', fetchFixture);
  fetchFixture.mockImplementation(async (url: unknown) =>
    String(url) === endpoint
      ? Response.json({
          bought: [{ productId: 'bought', name: 'Test cleanser' }],
          suggestions: [
            { productId: 'offer', name: 'Test moisturizer', coBuyers: 2, unitPrice: 36 },
          ],
          topSellers: [],
        })
      : Response.json({}),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  fetchFixture.mockReset();
  vi.mocked(invalidate).mockReset();
  realtime.modulesChanged.length = 0;
});

it.each([false, true])(
  'mounts exactly one offers card with pilot=%s and fetches POS on click only',
  async (useOffersSlot) => {
    const { container } = render(PageBody, { data: { ...contactData, useOffersSlot } });
    expect(container.querySelectorAll('[data-grid-id="offers"]')).toHaveLength(1);
    expect(screen.getAllByText(m.crm_offers_title())).toHaveLength(1);
    expect(screen.getByRole('link', { name: 'Botulinum toxin, one zone' })).toBeTruthy();
    expect(offerCalls()).toHaveLength(0);

    await fireEvent.click(screen.getByRole('button', { name: m.crm_offers_find() }));
    const suggestion = await screen.findByText('Test moisturizer');
    expect(screen.getByText('Test cleanser')).toBeTruthy();
    expect(suggestion.closest('li')?.textContent).toContain(formatMoney(36));
    expect(offerCalls()).toEqual([[endpoint]]);
  },
);

it.each([false, true])(
  'renders Finance but no offers grid cell when denied with pilot=%s',
  (useOffersSlot) => {
    const { container } = render(PageBody, {
      data: { ...contactData, canShowOffers: false, useOffersSlot },
    });
    expect(container.querySelector('[data-grid-id="offers"]')).toBeNull();
    expect(screen.queryByRole('button', { name: m.crm_offers_find() })).toBeNull();
    expect(screen.getByRole('link', { name: 'Botulinum toxin, one zone' })).toBeTruthy();
    expect(offerCalls()).toHaveLength(0);
  },
);

it('restores focus to the existing contact heading when a new page load omits the focused card', async () => {
  const { rerender } = render(PageBody, { data: contactData });
  const heading = screen.getByRole('heading', { level: 1 });
  expect(heading.id).toBe('crm-contact-title');
  expect(heading.getAttribute('tabindex')).toBe('-1');
  await tick();
  const button = screen.getByRole('button', { name: m.crm_offers_find() });
  button.focus();
  expect(document.activeElement).toBe(button);

  await rerender({ data: { ...contactData, canShowOffers: false } });
  expect(screen.queryByRole('button', { name: m.crm_offers_find() })).toBeNull();
  expect(document.activeElement).toBe(heading);
});

describe('a committed module hint (spec 163 slice 2)', () => {
  const user = page.data.user;
  beforeEach(() => {
    page.data.user = { ...user, supabaseId: 'profile-a' } as typeof user;
  });
  afterEach(() => {
    page.data.user = user;
  });

  // Each invalidate() call is held until the test releases it.
  const loads: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
  beforeEach(() => {
    loads.length = 0;
    vi.mocked(invalidate).mockImplementation(
      () => new Promise<void>((resolve, reject) => loads.push({ resolve, reject })),
    );
  });
  const hint = () => {
    expect(realtime.modulesChanged).toHaveLength(1);
    realtime.modulesChanged[0]!.handler();
  };
  const offersCell = (container: HTMLElement) => container.querySelector('[data-grid-id="offers"]');

  it('subscribes once for the active org and profile', () => {
    render(PageBody, { data: contactData });
    expect(realtime.modulesChanged.map(({ orgId, profileId }) => [orgId, profileId])).toEqual([
      ['org-a', 'profile-a'],
    ]);
  });

  it('hides the card before the recheck, moves focus to the heading and ignores an older load', async () => {
    const { container } = render(PageBody, { data: contactData });
    // The watcher's initial catch-up load starts before the hint.
    await waitFor(() => expect(loads).toHaveLength(1));
    await tick();
    const button = screen.getByRole('button', { name: m.crm_offers_find() });
    button.focus();

    hint();
    await tick();
    expect(offersCell(container)).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('heading', { level: 1 }));
    expect(loads).toHaveLength(2);

    // A pre-hint load lands: SvelteKit replaces page.data with the same org and
    // profile. Neither may lift the fence.
    page.data = { ...page.data, user: { ...page.data.user } };
    loads[0]!.resolve();
    await tick();
    await tick();
    expect(offersCell(container)).toBeNull();

    loads[1]!.resolve(); // post-hint recheck still admits the viewer
    await waitFor(() => expect(offersCell(container)).not.toBeNull());
  });

  it('keeps the card hidden when the post-hint recheck denies it', async () => {
    const { container, rerender } = render(PageBody, { data: contactData });
    hint();
    await tick();
    await rerender({ data: { ...contactData, canShowOffers: false } });
    loads.at(-1)!.resolve();
    await tick();
    await tick();
    expect(offersCell(container)).toBeNull();
    expect(screen.getByRole('link', { name: 'Botulinum toxin, one zone' })).toBeTruthy();
  });

  it('drops displayed and pending offers; a revealed card starts empty', async () => {
    const { container } = render(PageBody, { data: contactData });
    await fireEvent.click(screen.getByRole('button', { name: m.crm_offers_find() }));
    await screen.findByText('Test moisturizer');

    hint();
    await tick();
    expect(screen.queryByText('Test moisturizer')).toBeNull();
    loads.at(-1)!.resolve();
    await waitFor(() => expect(offersCell(container)).not.toBeNull());
    expect(screen.queryByText('Test moisturizer')).toBeNull();
    expect(screen.getByRole('button', { name: m.crm_offers_find() })).toBeTruthy();
  });

  it('keeps the page mounted and the card hidden when the recheck fails', async () => {
    const { container } = render(PageBody, { data: contactData });
    hint();
    await tick();
    loads.at(-1)!.reject(new Error('load failed'));
    await tick();
    await tick();
    expect(offersCell(container)).toBeNull();
    expect(screen.getByRole('heading', { level: 1 })).toBeTruthy();
  });

  it('keeps displayed offers on an unchanged focus refresh without a hint', async () => {
    render(PageBody, { data: contactData });
    await fireEvent.click(screen.getByRole('button', { name: m.crm_offers_find() }));
    await screen.findByText('Test moisturizer');
    for (const load of loads.splice(0)) load.resolve();

    document.dispatchEvent(new Event('visibilitychange'));
    await waitFor(() => expect(loads.length).toBeGreaterThan(0));
    for (const load of loads.splice(0)) load.resolve();
    await tick();
    expect(screen.getByText('Test moisturizer')).toBeTruthy();
  });
});
