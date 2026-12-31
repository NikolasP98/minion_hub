// @vitest-environment happy-dom
import { cleanup, render, waitFor } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';
import type { ComponentProps } from 'svelte';
import * as m from '$lib/paraglide/messages';
import PageBody from './PageBody.svelte';

const chart = vi.hoisted(() => ({ instances: new Map<Element, ReturnType<typeof vi.fn>>() }));
vi.mock('echarts', () => ({
  registerTheme: vi.fn(),
  init: (container: Element) => {
    const setOption = vi.fn();
    chart.instances.set(container, setOption);
    return {
      setOption,
      on: vi.fn(),
      resize: vi.fn(),
      dispatchAction: vi.fn(),
      getOption: () => setOption.mock.lastCall?.[0],
      dispose: () => chart.instances.delete(container),
    };
  },
}));
vi.mock(
  '$lib/components/dashboard/EditableGrid.svelte',
  () => import('./FinanceGrid.fixture.svelte'),
);
vi.mock('$lib/access/can.svelte', () => ({ canAct: () => false }));
vi.mock('$lib/state/features/user.svelte', () => ({ isAdmin: { value: false } }));

afterEach(() => {
  cleanup();
  chart.instances.clear();
});

function financeData(masked: boolean): ComponentProps<typeof PageBody>['data'] {
  const summary = {
    currency: 'PEN',
    totalNet: 100,
    totalTax: 10,
    taxRate: 0.1,
    avgTicket: 100,
    invoiceCount: 1,
    uniqueClients: 1,
    newClients: 1,
    voidCount: 0,
    voidRate: 0,
  };
  return {
    timeZone: 'UTC',
    period: { from: null, to: null, bucket: 'month' },
    dataSpan: { min: '', max: '' },
    streamed: {
      data: Promise.resolve({
        hasData: true,
        summary: masked
          ? { ...summary, sensitiveMasked: true as const }
          : {
              ...summary,
              sensitiveMasked: false as const,
              totalCogs: 27,
              netRevenue: 63,
              totalGross: 110,
              totalDiscount: 10,
              discountRate: 0.1,
              marginRate: 0.63,
            },
        series: [
          {
            bucket: '2026-03-01',
            revenue: 100,
            invoices: 1,
            tax: 10,
            opCost: masked ? 0 : 27,
            discount: masked ? 0 : 10,
            gross: masked ? 0 : 110,
            voided: 0,
          },
        ],
        products: [],
        clients: [],
      }),
    },
  };
}

function revenueChart() {
  const entry = [...chart.instances].find(
    ([node]) => node.getAttribute('aria-label') === m.fin_chart_revenue_area(),
  );
  return entry?.[1];
}

it('updates the Finance dashboard presentation when viewer permissions change', async () => {
  const view = render(PageBody, { data: financeData(false) });
  const discountLabel = await view.findByText(m.fin_kpi_discount_rate());
  expect(discountLabel.closest('a')?.textContent).toContain('10.0%');
  expect(view.getByText(m.fin_chart_deduct_note())).toBeTruthy();
  await waitFor(() => expect(revenueChart()?.mock.lastCall?.[0].series).toHaveLength(5));

  await view.rerender({ data: financeData(true) });
  await waitFor(() => expect(revenueChart()?.mock.lastCall?.[0].series).toHaveLength(3));

  const last = revenueChart()?.mock.lastCall;
  expect
    .soft(last?.[0].series)
    .not.toContainEqual(expect.objectContaining({ name: m.fin_chart_discount() }));
  expect.soft(last?.[1]).toMatchObject({ notMerge: true });
  expect.soft(view.queryByText(m.fin_kpi_discount_rate())).toBeNull();
  expect.soft(view.queryByText(m.fin_chart_deduct_note())).toBeNull();
});
