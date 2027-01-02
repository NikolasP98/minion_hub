// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/svelte';
import type { ComponentProps } from 'svelte';
vi.mock('$app/environment', async (load) => ({
  ...(await load<typeof import('$app/environment')>()),
  browser: true,
}));
vi.mock('@sentry/sveltekit', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock(
  '$app/state',
  async () => import('../../../../../../tests/fixtures/pending-submission/page.svelte'),
);
vi.mock('$app/navigation', () => ({ invalidate: vi.fn(), goto: vi.fn(), afterNavigate: vi.fn() }));
vi.mock('$lib/access/can.svelte', () => ({ canAct: () => true, canViewPath: () => true }));
vi.mock('$lib/services/actions/context', () => ({ useActions: () => ({ runCommand: vi.fn() }) }));
import PageBody from './PageBody.svelte';
type Data = ComponentProps<typeof PageBody>['data'];
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});
it('renders the authoritative confirmed quantity after another staff member confirms over a local draft', async () => {
  const occurrence = {
    id: 'count-a',
    schedule_id: 'schedule-a',
    warehouse_id: 'warehouse-a',
    warehouse_name: 'Synthetic warehouse A',
    due_at: new Date(),
    opened_at: new Date(),
    revision: 1,
    confirmed_at: null,
    confirmed_by: null,
    observed_at: null,
    alert_capability: 'stock:edit' as const,
    lines: [
      { itemId: 'item-a', name: 'Synthetic item', uom: 'unit', systemQty: '10', countedQty: null },
    ],
  };
  const view = render(PageBody, { data: { occurrence } as Data });
  const draft = view.getByRole('textbox', { name: 'Synthetic item · unit' });
  await fireEvent.input(draft, { target: { value: '9' } });
  expect((draft as HTMLInputElement).value).toBe('9');
  await view.rerender({
    data: {
      occurrence: {
        ...occurrence,
        revision: 2,
        confirmed_at: new Date(),
        confirmed_by: 'another-staff',
        observed_at: new Date(),
        lines: [{ ...occurrence.lines[0], countedQty: '7' }],
      },
    } as Data,
  });
  const confirmed = view.getByRole('textbox', {
    name: 'Synthetic item · unit',
  }) as HTMLInputElement;
  expect(confirmed.value).toBe('7');
  expect(confirmed.disabled).toBe(true);
  expect(view.queryByRole('checkbox')).toBeNull();
});

it('retains milliseconds so the default observation time cannot precede a just-opened count', () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-30T10:00:00.950Z'));
  const opened = new Date('2026-12-30T10:00:00.900Z');
  const occurrence = {
    id: 'count-now',
    schedule_id: 'schedule-now',
    warehouse_id: 'warehouse-now',
    warehouse_name: 'Synthetic warehouse',
    due_at: opened,
    opened_at: opened,
    revision: 1,
    confirmed_at: null,
    confirmed_by: null,
    observed_at: null,
    alert_capability: 'stock:edit' as const,
    lines: [
      { itemId: 'item-now', name: 'Synthetic item', uom: 'unit', systemQty: '0', countedQty: null },
    ],
  };
  const view = render(PageBody, { data: { occurrence } as Data });
  const field = view.container.querySelector('input[type="datetime-local"]') as HTMLInputElement;
  expect(field).not.toBeNull();
  const time = new Date(field.value).getTime();
  expect(time).toBeGreaterThanOrEqual(opened.getTime());
  expect(time).toBeLessThanOrEqual(Date.now());
});
