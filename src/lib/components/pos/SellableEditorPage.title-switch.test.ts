// @vitest-environment happy-dom
/** Review of #1042 (M1): a title (name) save queued before the editor switches product still
 *  reaches that product, and its failure names it. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';

vi.mock('$app/environment', async (importOriginal) => ({
  ...(await importOriginal<typeof import('$app/environment')>()),
  browser: true,
}));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
const toast = vi.hoisted(() => ({ toastError: vi.fn() }));
vi.mock('$lib/state/ui/toast.svelte', async (importOriginal) => ({
  ...(await importOriginal<typeof import('$lib/state/ui/toast.svelte')>()),
  ...toast,
}));

const { default: SellableEditorPage } = await import('./SellableEditorPage.svelte');

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const p = {
  productId: 'prod-1',
  code: 'AFI1',
  name: 'Afinamiento Facial',
  category: null,
  unitPrice: 100,
  active: true,
  kind: 'service' as const,
  tags: [],
};
const base = {
  stockEnabled: true,
  stockItems: [],
  consumption: [],
  categories: [],
  takenCodes: [],
  editing: p,
};

async function rename(value: string) {
  await fireEvent.click(screen.getByRole('heading', { level: 1 }));
  const input = screen.getByRole('textbox', { name: /name|nombre/i }) as HTMLInputElement;
  await fireEvent.input(input, { target: { value } });
  await fireEvent.keyDown(input, { key: 'Enter' });
}

describe('SellableEditorPage title autosave across a product switch', () => {
  it('a queued rename still reaches its product; its failure names it', async () => {
    let releaseFirst!: () => void;
    const sellableCalls: [string, unknown][] = [];
    let call = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) => {
        if (!String(url).startsWith('/api/pos/sellables/'))
          return Promise.resolve({ ok: true, json: async () => ({ items: [] }) });
        sellableCalls.push([String(url), JSON.parse(String(init?.body))]);
        if (++call === 1)
          return new Promise((resolve) => {
            releaseFirst = () => resolve({ ok: true, json: async () => ({}) });
          });
        return Promise.resolve({ ok: false, status: 400, json: async () => ({ error: 'nope' }) });
      }),
    );
    const view = render(SellableEditorPage, { props: base });

    await rename('Afinamiento A');
    await vi.waitFor(() => expect(sellableCalls).toHaveLength(1));
    await rename('Afinamiento B'); // queued behind the first
    await view.rerender({ ...base, editing: { ...p, productId: 'prod-2', name: 'Otro' } });
    releaseFirst();

    await vi.waitFor(() => expect(sellableCalls).toHaveLength(2));
    expect(sellableCalls[1]).toEqual(['/api/pos/sellables/prod-1', { name: 'Afinamiento B' }]);
    await vi.waitFor(() => expect(toast.toastError).toHaveBeenCalledTimes(1));
    expect(toast.toastError.mock.calls[0][0]).toContain(p.name);
  });
});
