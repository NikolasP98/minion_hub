// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';

const toast = vi.hoisted(() => ({ toastError: vi.fn() }));
vi.mock('$lib/state/ui/toast.svelte', async (importOriginal) => ({
  ...(await importOriginal<typeof import('$lib/state/ui/toast.svelte')>()),
  ...toast,
}));

const { default: CompositionEditor } = await import('./CompositionEditor.svelte');

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('a package refusal names the base-service rule and rolls the row back', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init?: RequestInit) => {
      if (init?.method === 'PATCH')
        return Promise.resolve({
          ok: false,
          status: 409,
          json: async () => ({ error: 'refused', code: 'package_service_consumption' }),
        });
      if (url.includes('/components'))
        return Promise.resolve({
          ok: true,
          json: async () => ({ components: [], packageValidityDays: null }),
        });
      return Promise.resolve({
        ok: true,
        json: async () => [{ itemId: 'tensis', qtyPerUnit: 1, note: null }],
      });
    }),
  );
  const pack = {
    productId: 'pack-refusal',
    code: 'PK',
    name: 'Afinamiento de Rostro (completo)',
    unitPrice: 300,
    kind: 'bundle' as const,
    active: true,
  };
  const view = render(CompositionEditor, {
    props: {
      sellable: pack,
      sellables: [pack],
      stockItems: [{ id: 'tensis', code: 'T', name: 'Tensis', uom: 'ml' }],
      stockEnabled: true,
      canEdit: true,
      onChanged: () => {},
    },
  });
  const input = await waitFor(() => {
    const found = view.container.querySelector<HTMLInputElement>('input[type="number"]');
    expect(found).toBeTruthy();
    return found!;
  });

  input.value = '3';
  await fireEvent.change(input);

  await waitFor(() => expect(toast.toastError).toHaveBeenCalledTimes(1));
  expect(String(toast.toastError.mock.calls[0][0])).toMatch(/servicio base|base service/i);
  await waitFor(() => expect(input.value).toBe('1'));
});
