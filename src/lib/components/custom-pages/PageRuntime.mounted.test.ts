// @vitest-environment happy-dom
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';
import type { CustomPageDocument } from '$lib/custom-pages/document';
import { assertPattern } from '$lib/a11y/assert-pattern';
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

it.each([
  [401, 'Authentication required'],
  [403, 'No active organization for this request'],
])('clears loaded rows on a %i denial from the Hub hook', async (status, error) => {
  const fetcher = vi
    .fn<() => Promise<Response>>()
    .mockResolvedValueOnce(apiRows())
    .mockResolvedValueOnce(Response.json({ error }, { status }));
  vi.stubGlobal('fetch', fetcher);
  const view = render(PageRuntime, {
    id: 'page-a',
    revision: 1,
    document,
    commandEndpoint: '/api/dev/loans-pack/page-a',
  });
  await view.findByText('Lamp');
  window.dispatchEvent(new Event('focus'));
  await waitFor(() => {
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(view.queryByText('Lamp')).toBeNull();
    expect(view.queryByText('Gloves')).toBeNull();
  });
});

it('preserves the named shared grid keyboard pattern', async () => {
  vi.stubGlobal('fetch', async () => apiRows());
  const view = render(PageRuntime, { id: 'page-a', revision: 1, document });
  await view.findByText('Lamp');
  await assertPattern(view.container, 'grid');
});
