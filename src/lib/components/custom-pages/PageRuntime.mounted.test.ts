// @vitest-environment happy-dom
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';
import type { CustomPageDocument } from '$lib/custom-pages/document';
import { assertPattern } from '$lib/a11y/assert-pattern';
import { setLanguageTag } from '$lib/paraglide/runtime';
import PageRuntime from './PageRuntime.svelte';

const document: CustomPageDocument = {
  components: [
    { id: 'category', kind: 'select', label: 'Category', options: ['Equipment', 'Supplies'] },
    {
      id: 'products',
      kind: 'table',
      label: 'Products',
      dataset: 'finance.products',
      columns: ['code', 'category'],
      filter: { kind: 'filterEq', componentId: 'category', column: 'category' },
    },
    { id: 'refresh', kind: 'button', label: 'Refresh', actionId: 'list' },
  ],
  actions: [{ id: 'list', kind: 'dataset.read', tableId: 'products' }],
};
const apiRows = () =>
  Response.json({
    kind: 'rows',
    componentId: 'products',
    value: {
      columns: [
        { name: 'code', type: 'text' },
        { name: 'category', type: 'text' },
      ],
      rows: [
        { code: 'Lamp', category: 'Equipment' },
        { code: 'Gloves', category: 'Supplies' },
      ],
      limited: false,
    },
  });
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  setLanguageTag(() => 'en');
});

it.each([
  ['en', 'This module is switched off for this organization.', 'Retry'],
  ['es', 'Este módulo está desactivado para esta organización.', 'Reintentar'],
] as const)(
  'shows a localized module refusal with no Retry in %s',
  async (language, message, retry) => {
    setLanguageTag(() => language);
    vi.stubGlobal('fetch', async () =>
      Response.json({ error: 'module_disabled' }, { status: 404 }),
    );

    const view = render(PageRuntime, { id: 'page-a', revision: 2, document });

    expect(await view.findByText(message)).toBeTruthy();
    expect(view.queryByRole('button', { name: retry })).toBeNull();
  },
);

it('keeps Retry for a transient read failure', async () => {
  vi.stubGlobal('fetch', async () => Response.json({ error: 'read_failed' }, { status: 503 }));
  const view = render(PageRuntime, { id: 'page-a', revision: 2, document });
  expect(await view.findByRole('button', { name: 'Retry' })).toBeTruthy();
});

it('filters by named Select without a request and resets state across page lifetimes', async () => {
  const fetcher = vi.fn(async () => apiRows());
  vi.stubGlobal('fetch', fetcher);
  const first = render(PageRuntime, { id: 'page-a', revision: 2, document });
  const select = first.getByRole('combobox', { name: 'Category' });
  await first.findByText('Lamp');
  await fireEvent.change(select, { target: { value: 'Supplies' } });
  await waitFor(() => expect(first.queryByText('Lamp')).toBeNull());
  expect(first.getByText('Gloves')).toBeTruthy();
  expect(fetcher).toHaveBeenCalledOnce();
  first.unmount();
  const second = render(PageRuntime, { id: 'page-b', revision: 2, document });
  await second.findByText('Lamp');
  const reopened = second.getByRole('combobox', { name: 'Category' });
  if (!(reopened instanceof HTMLSelectElement)) throw new Error('expected the named native Select');
  expect(reopened.value).toBe('');
});

it('shows only local sample rows in a draft and never enables its server action', async () => {
  const fetcher = vi.fn();
  vi.stubGlobal('fetch', fetcher);
  const view = render(PageRuntime, { id: 'page-draft', revision: 1, document, preview: true });
  expect(view.getByRole('button', { name: 'Refresh' }).hasAttribute('disabled')).toBe(true);
  expect(await view.findByText('Sample 1')).toBeTruthy();
  expect(fetcher).not.toHaveBeenCalled();
});

it('aborts an in-flight table read when leaving the page', () => {
  const fetcher = vi.fn<(_url: string, _init: RequestInit) => Promise<Response>>(
    () => new Promise<Response>(() => {}),
  );
  vi.stubGlobal('fetch', fetcher);
  const view = render(PageRuntime, { id: 'page-a', revision: 1, document });
  const signal = fetcher.mock.calls[0][1].signal;
  expect(signal?.aborted).toBe(false);
  view.unmount();
  expect(signal?.aborted).toBe(true);
});

it('preserves the named shared grid keyboard pattern', async () => {
  vi.stubGlobal('fetch', async () => apiRows());
  const view = render(PageRuntime, { id: 'page-a', revision: 1, document });
  await view.findByText('Lamp');
  await assertPattern(view.container, 'grid');
});
