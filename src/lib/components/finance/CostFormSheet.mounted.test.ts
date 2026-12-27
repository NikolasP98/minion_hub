// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';
import { DEFAULT_COST_TYPES } from '$lib/finance/cost-types';
import * as m from '$lib/paraglide/messages';
import CostFormSheet from './CostFormSheet.svelte';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function open() {
  const onsaved = vi.fn();
  const onclose = vi.fn();
  render(CostFormSheet, {
    types: [...DEFAULT_COST_TYPES],
    currency: 'PEN',
    period: { from: '2026-03-01', to: '2026-03-31' },
    stockOn: false,
    onsaved,
    onclose,
  });
  const amount = screen.getByRole('spinbutton');
  return {
    onsaved,
    onclose,
    type: (value: string) => fireEvent.input(amount, { target: { value } }),
  };
}
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name });

it('keeps the form and its warning when the connection drops, and refreshes on close', async () => {
  vi.stubGlobal('fetch', () => Promise.reject(new TypeError('offline')));
  const { onsaved, onclose, type } = open();
  await type('100');
  await fireEvent.click(button(m.common_save()));
  expect((await screen.findByRole('alert')).textContent).toContain(m.fin_costs_error_unknown());
  expect(onclose).not.toHaveBeenCalled();
  expect(onsaved).not.toHaveBeenCalled();
  expect(button(m.common_save()).disabled).toBe(true);

  await fireEvent.click(button(m.common_cancel()));
  expect(onclose).toHaveBeenCalledOnce();
  expect(onsaved).toHaveBeenCalledOnce();
});

it('names the limit of a too large amount', async () => {
  const { type } = open();
  await type('1000000000');
  expect(screen.getByText(/999,999,999\.99/)).toBeTruthy();
  expect(button(m.common_save()).disabled).toBe(true);
});
