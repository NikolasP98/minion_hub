// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/svelte';
import type { ComponentProps } from 'svelte';
import PageBody from './PageBody.svelte';

vi.mock('$app/environment', async (importOriginal) => ({
  ...(await importOriginal<typeof import('$app/environment')>()),
  browser: true,
}));
vi.mock('@sentry/sveltekit', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock(
  '$app/state',
  async () => import('../../../../../tests/fixtures/pending-submission/page.svelte'),
);
vi.mock('$app/navigation', () => ({ invalidate: vi.fn(), goto: vi.fn(), afterNavigate: vi.fn() }));
vi.mock('$lib/access/can.svelte', () => ({ canAct: () => true, canViewPath: () => true }));

type Data = ComponentProps<typeof PageBody>['data'];
const item = (
  id: string,
  qtyOnHand: number,
  qtyElsewhere: { warehouse: string; qty: number }[],
  lowStock = false,
) => ({
  id,
  code: id,
  name: id,
  uom: 'Unidad',
  archivedAt: null,
  qtyOnHand,
  qtyElsewhere,
  stockValue: 0,
  reorderLevel: lowStock ? 100 : null,
  lowStock,
  lastRestockCost: null,
  lastSupplierName: null,
  tags: [],
  inheritedTags: [],
});

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.tagName === 'TR' ? 44 : 480;
  });
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(1200);
});
afterEach(() => cleanup());

it('names units outside the default warehouse; one-warehouse items keep the plain total', () => {
  const { container } = render(PageBody, {
    data: {
      openNew: false,
      showArchived: false,
      uoms: [],
      tags: [],
      customProperties: { definitions: [], values: {}, recordAccess: {} },
      items: [
        item('split', 51, [{ warehouse: 'Loans', qty: 1 }]),
        item('low', 0.3, [{ warehouse: 'Loans', qty: 0.1 }], true),
        item('plain', 50, []),
      ],
    } as unknown as Data,
  });
  const text = (container.textContent ?? '').replace(/\s+/g, ' ');
  expect(text).toContain('50 + 1 in Loans');
  expect(text).toContain('0.2 + 0.1 in Loans');
  expect(text.match(/in Loans/g)).toHaveLength(2);
});
