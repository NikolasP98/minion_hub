// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import type { ComponentProps } from 'svelte';
import * as m from '$lib/paraglide/messages';
import Page from './+page.svelte';

const navigation = vi.hoisted(() => ({ invalidateAll: vi.fn<() => Promise<void>>() }));
vi.mock('$app/navigation', async (original) => ({
  ...(await original<typeof import('$app/navigation')>()),
  invalidateAll: navigation.invalidateAll,
}));
vi.mock('$app/state', () => ({
  page: {
    data: { activeOrgId: 'fixture-org', user: { id: 'fixture-admin' } },
    url: new URL('http://localhost/settings/modules'),
  },
  updated: { current: false },
  navigating: null,
}));
vi.mock('$lib/state/plugin-nav.svelte', () => ({
  setPluginEnabled: vi.fn(),
  MODULES_QUERY_KEY: ['fixture-modules'],
}));

type Data = ComponentProps<typeof Page>['data'];
const data = (enabled: boolean) => {
  const fixture: Pick<Data, 'modules'> = { modules: { finances: true, susii: enabled } };
  return fixture as unknown as Data;
};
const toggle = () => screen.getByRole<HTMLButtonElement>('switch', { name: m.fin_susii_title() });
const fetcher = vi.fn();
beforeEach(() => {
  fetcher.mockReset();
  navigation.invalidateAll.mockReset().mockResolvedValue(undefined);
  vi.stubGlobal('fetch', fetcher);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Susii module switch', () => {
  it.each([
    [
      'refuses the save',
      (resolve: (value: Response) => void) => resolve(new Response(null, { status: 403 })),
    ],
    [
      'loses the request',
      (_resolve: (value: Response) => void, reject: (cause: Error) => void) =>
        reject(new Error('Fixture connection lost')),
    ],
  ] as const)(
    'rolls back a pending enable and shows an error when the server %s',
    async (_, fail) => {
      let resolve!: (value: Response) => void;
      let reject!: (cause: Error) => void;
      fetcher.mockImplementationOnce(
        () =>
          new Promise<Response>((yes, no) => {
            resolve = yes;
            reject = no;
          }),
      );
      render(Page, { data: data(false) });

      await fireEvent.click(toggle());
      expect(toggle().getAttribute('aria-checked')).toBe('true');
      expect(toggle().disabled).toBe(true);
      await fireEvent.click(toggle());
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(JSON.parse(fetcher.mock.calls[0]![1].body)).toEqual({
        moduleId: 'susii',
        enabled: true,
      });

      fail(resolve, reject);
      expect(await screen.findByText(m.fin_module_error())).toBeTruthy();
      expect(toggle().getAttribute('aria-checked')).toBe('false');
      expect(toggle().disabled).toBe(false);
    },
  );

  it('keeps the switch on until the server confirms disabling and blocks another click', async () => {
    let confirm!: (value: Response) => void;
    fetcher.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          confirm = resolve;
        }),
    );
    const view = render(Page, { data: data(true) });
    navigation.invalidateAll.mockImplementationOnce(async () => {
      await view.rerender({ data: data(false) });
    });

    await fireEvent.click(toggle());
    expect(toggle().getAttribute('aria-checked')).toBe('true');
    expect(toggle().disabled).toBe(true);
    await fireEvent.click(toggle());
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetcher.mock.calls[0]![1].body)).toEqual({
      moduleId: 'susii',
      enabled: false,
    });

    confirm(Response.json({ ok: true }));
    await waitFor(() => {
      expect(toggle().getAttribute('aria-checked')).toBe('false');
      expect(toggle().disabled).toBe(false);
    });
  });
});
