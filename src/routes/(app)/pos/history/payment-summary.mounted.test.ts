// @vitest-environment happy-dom
import { cleanup, render, screen, within } from '@testing-library/svelte';
import { afterEach, expect, it } from 'vitest';
import { formatMoney } from '$lib/utils/format';
import PaymentSummaryTable from './PaymentSummaryTable.svelte';

afterEach(cleanup);

it('shows a method that closed below zero as counted, with no difference', () => {
  render(PaymentSummaryTable, {
    total: 0,
    methodTotals: { plin: -100, cash: -50 },
    expected: { plin: -100, cash: -50 },
    counted: { plin: -100, cash: 0 },
  });
  const row = (name: string) =>
    within(screen.getByRole('row', { name: new RegExp(`^${name}`) }))
      .getAllByRole('cell')
      .map((cell) => cell.textContent?.trim());
  const minus = formatMoney(-100);
  expect(row('plin')).toEqual(['plin', minus, minus, minus, formatMoney(0)]);
  expect(row('cash').slice(3)).toEqual([formatMoney(0), formatMoney(50)]);
});
