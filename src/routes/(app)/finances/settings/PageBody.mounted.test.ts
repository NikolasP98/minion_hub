// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import type { ComponentProps } from 'svelte';
import { tick } from 'svelte';
import * as m from '$lib/paraglide/messages';
import { financeSync } from '$lib/state/features/finance-sync.svelte';
import PageBody from './PageBody.svelte';

const navigation = vi.hoisted(() => ({ invalidate: vi.fn<() => Promise<void>>() }));
vi.mock('$app/navigation', async (original) => ({
  ...(await original<typeof import('$app/navigation')>()),
  invalidate: navigation.invalidate,
}));
vi.mock('$app/state', () => ({
  page: {
    data: { activeOrgId: 'fixture-org' },
    url: new URL('http://localhost/finances/settings'),
  },
  updated: { current: false },
  navigating: null,
}));
vi.mock('$lib/access/can.svelte', () => ({ canAct: () => true }));

type Data = ComponentProps<typeof PageBody>['data'];
const data = (on = false, lastSyncAt: Date | null = null) =>
  ({
    contributions: on
      ? [
          {
            id: 'susii',
            connection: {
              businessId: 123,
              enabled: true,
              hasCredentials: true,
              lastSyncAt,
              lastProbeStatus: null,
            },
          },
        ]
      : [],
    sunatSource: null,
    settings: { currency: 'PEN', taxRate: 0.18, fxMode: 'auto' },
    periodLocks: [],
  }) as unknown as Data;

const fetcher = vi.fn();
beforeEach(() => {
  navigation.invalidate.mockReset();
  fetcher.mockReset().mockImplementation(async () => Response.json({}));
  vi.stubGlobal('fetch', fetcher);
});
afterEach(() => {
  cleanup();
  financeSync.reset();
  vi.unstubAllGlobals();
});

describe('Finances settings', () => {
  it('keeps typed SUNAT text on focus when the page data endpoint would fail', async () => {
    fetcher.mockImplementation(async (url: string) =>
      url.includes('__data.json') ? new Response(null, { status: 500 }) : Response.json({}),
    );
    const view = render(PageBody, { data: data() });
    let invalidation = Promise.resolve();
    navigation.invalidate.mockImplementation(() => {
      invalidation = (async () => {
        // Model SvelteKit replacing the route with its error page on a failed invalidation.
        const response = await fetch('/finances/settings/__data.json');
        if (!response.ok) view.unmount();
      })();
      return invalidation;
    });
    const field = screen.getByLabelText<HTMLInputElement>(m.finance_settings_sunat_client_id());
    await fireEvent.input(field, { target: { value: 'unsaved-client-id' } });
    await fireEvent.focus(window);
    await invalidation;

    expect(
      screen.getByLabelText<HTMLInputElement>(m.finance_settings_sunat_client_id()).value,
    ).toBe('unsaved-client-id');
    expect(navigation.invalidate).not.toHaveBeenCalled();
  });

  it('only shows the empty import message after a successful status response', async () => {
    render(PageBody, { data: data(true) });
    expect(screen.queryByText(m.fin_susii_no_import())).toBeNull();
    fetcher.mockResolvedValueOnce(new Response(null, { status: 500 }));
    await financeSync.refresh('susii');
    await tick();
    expect(screen.queryByText(m.fin_susii_no_import())).toBeNull();

    fetcher.mockResolvedValueOnce(Response.json({ status: null, active: false }));
    await financeSync.refresh('susii');
    await tick();
    expect(screen.getByText(m.fin_susii_no_import())).toBeTruthy();
  });

  it('retains last sync history when a successful status read has no job', async () => {
    render(PageBody, { data: data(true, new Date('2026-12-28T18:30:00Z')) });
    fetcher.mockResolvedValueOnce(Response.json({ status: null, active: false }));
    await financeSync.refresh('susii');
    await tick();
    expect(screen.getByText(new RegExp(m.fin_connector_last_sync()))).toBeTruthy();
    expect(screen.queryByText(m.fin_susii_no_import())).toBeNull();
  });

  it('keeps the provider diagnostic out of a failed import card', async () => {
    render(PageBody, { data: data(true) });
    fetcher.mockResolvedValueOnce(
      Response.json({
        status: 'failed',
        active: false,
        error: 'fixture diagnostic in the provider language',
      }),
    );
    await financeSync.refresh('susii');
    await tick();
    expect(screen.getAllByText(m.fin_sync_status_failed()).length).toBeGreaterThan(0);
    expect(screen.getByText(m.fin_susii_import_failed())).toBeTruthy();
    expect(screen.queryByText('fixture diagnostic in the provider language')).toBeNull();
  });
});
