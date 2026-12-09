// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { tick } from 'svelte';
import * as m from '$lib/paraglide/messages';
import { contactData, contactId } from '$lib/stories/Layouts/_fixtures/crm-contact';
import { formatMoney } from '$lib/utils/format';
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
vi.mock('$lib/realtime/org-events', async (load) => ({
  ...(await load<typeof import('$lib/realtime/org-events')>()),
  subscribeOrgBroadcast: () => () => {},
  subscribeMessageCommitted: () => () => {},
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
