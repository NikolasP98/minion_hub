// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as m from '$lib/paraglide/messages';

const context = vi.hoisted(() => ({
  can: true,
  page: {
    url: new URL('http://localhost/pos/sell'),
    data: {
      posSettings: {
        methods: [
          { id: 'cash', label: 'Efectivo', enabled: true, takesTendered: true },
          { id: 'card', label: 'Tarjeta', enabled: true, takesTendered: false },
        ],
      },
      cashCountsDue: [] as unknown[],
    } as Record<string, unknown>,
  },
}));
vi.mock('$app/state', () => ({ page: context.page }));
vi.mock('$app/navigation', () => ({ invalidate: vi.fn(async () => {}) }));
vi.mock('$lib/access/can.svelte', () => ({ canAct: () => context.can, canViewPath: () => true }));
vi.mock('$lib/state/ui/toast.svelte', () => ({
  toastAsync: <T>(operation: Promise<T>) => operation,
}));

import CashCountDue from './CashCountDue.svelte';

const due = [{ id: 's1', closedAt: '2026-11-28T05:00:00Z', expected: { cash: 120, card: 300 } }];

afterEach(() => {
  cleanup();
  context.can = true;
  context.page.data.cashCountsDue = [];
  vi.unstubAllGlobals();
  sessionStorage.clear();
});

describe('CashCountDue (spec 148 S2)', () => {
  it('asks a manager for the real cash of an auto-closed shift and saves it', async () => {
    context.page.data.cashCountsDue = due;
    const fetchMock = vi.fn(async () => new Response('{"ok":true}'));
    vi.stubGlobal('fetch', fetchMock);
    render(CashCountDue);
    expect(await screen.findByRole('dialog')).toBeTruthy();
    const input = screen.getByLabelText(m.pos_shift_counted()) as HTMLInputElement;
    const save = screen.getByRole('button', { name: m.pos_cash_count_save() }) as HTMLButtonElement;
    // Blank is "not counted yet", never 0: nothing can be saved until a figure is typed.
    expect(input.value).toBe('');
    expect(save.disabled).toBe(true);
    input.focus();
    await fireEvent.input(input, { target: { value: '100' } });
    expect(save.disabled).toBe(false);
    await fireEvent.click(screen.getByRole('button', { name: m.pos_cash_count_save() }));
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/pos/shifts/s1/cash-count',
      expect.objectContaining({ body: JSON.stringify({ counted: { cash: 100 } }) }),
    );
  });

  it('stays silent without pos:manage or when nothing is owed', () => {
    context.page.data.cashCountsDue = due;
    context.can = false;
    render(CashCountDue);
    expect(screen.queryByRole('dialog')).toBeNull();
    cleanup();
    context.can = true;
    context.page.data.cashCountsDue = [];
    render(CashCountDue);
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
