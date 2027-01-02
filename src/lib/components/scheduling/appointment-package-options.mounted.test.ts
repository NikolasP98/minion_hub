// @vitest-environment happy-dom
import { cleanup, render } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';
import AppointmentCreatePanel from './AppointmentCreatePanel.svelte';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('offers grants only for services still available to book', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) =>
      Response.json(
        url.startsWith('/api/pos/packages/grants')
          ? {
              grants: ['available', 'inactive', 'removed'].map((product) => ({
                grant: { id: product + '-grant', serviceProductId: product, expiresAt: null },
                sessionsRemaining: 2,
                status: 'active',
              })),
            }
          : {},
      ),
    ),
  );
  const view = render(AppointmentCreatePanel, {
    props: {
      eventTypes: [
        { id: 'live-event', title: 'Available treatment', productId: 'available', length: 30 },
        {
          id: 'inactive-event',
          title: 'Inactive treatment',
          productId: 'inactive',
          length: 30,
          active: false,
        },
      ],
      resources: [],
      initialPartyId: 'fixture-party',
      mutationScope: 'fixture',
      timeZone: 'UTC',
      canBook: false,
      onbooked: () => {},
      oncancel: () => {},
    },
  });
  const option = await view.findByRole('option', { name: /Available treatment/ });
  expect(option).toHaveProperty('value', 'available-grant');
  expect(view.container.querySelector('option[value="inactive-grant"]')).toBeNull();
  expect(view.container.querySelector('option[value="removed-grant"]')).toBeNull();
});
