// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import Combobox from './Combobox.svelte';

afterEach(() => cleanup());

type Item = { id: string; name: string };
const items: Item[] = [
  { id: 'a', name: 'Ácido' },
  { id: 'b', name: 'Botox' },
];

// 2026-12-17: syncing the bound value into the machine fired onValueChange on
// mount, so a catalog editor autosaved its whole insumo list just by opening.
it('reports a user pick, never its own value sync on mount', async () => {
  const onValueChange = vi.fn();
  const view = render(Combobox, {
    props: {
      id: 'insumo-combobox',
      items,
      value: 'a',
      itemToValue: (i: unknown) => (i as Item).id,
      itemToString: (i: unknown) => (i as Item).name,
      ariaLabel: 'Insumo',
      onValueChange,
    },
  });
  const input = view.getByRole('combobox') as HTMLInputElement;
  await waitFor(() => expect(input.value).toBe('Ácido'));
  expect(onValueChange).not.toHaveBeenCalled();

  await fireEvent.click(input);
  const option = await waitFor(() => {
    const found = [...document.querySelectorAll<HTMLElement>('[data-part="item"]')].find((el) =>
      el.textContent?.includes('Botox'),
    );
    expect(found).toBeTruthy();
    return found!;
  });
  await fireEvent.click(option);

  await waitFor(() => expect(onValueChange).toHaveBeenCalledWith('b'));
  expect(onValueChange).toHaveBeenCalledTimes(1);
});
