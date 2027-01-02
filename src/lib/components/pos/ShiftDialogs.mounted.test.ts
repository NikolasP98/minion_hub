// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as m from '$lib/paraglide/messages';
import { formatMoney } from '$lib/utils/format';

const context = vi.hoisted(() => ({
  can: true,
  page: {
    url: new URL('http://localhost/pos/sell'),
    data: {
      posSettings: {
        methods: [{ id: 'cash', label: 'Cash', enabled: true, takesTendered: true }],
      },
      openShift: null,
      openerName: 'Cashier',
      openShifts: [],
    } as Record<string, unknown>,
  },
}));
vi.mock('$app/state', () => ({ page: context.page }));
vi.mock('$app/navigation', () => ({ invalidate: vi.fn(async () => {}) }));
vi.mock('$lib/access/can.svelte', () => ({
  canAct: () => context.can,
  canViewPath: () => true,
}));
vi.mock('$lib/state/ui/toast.svelte', () => ({
  toastAsync: <T>(operation: Promise<T>) => operation,
}));

import Host from './ShiftDialogs.fixture.svelte';
import ShiftBanner from './ShiftBanner.svelte';

const openShift = {
  shift: { id: 's1', openedAt: new Date().toISOString(), openingFloat: { cash: 10 } },
  summary: { ticketCount: 0, voidCount: 0, gross: 0, byMethod: {} },
};

afterEach(() => {
  cleanup();
  context.can = true;
  context.page.data.openShift = null;
  vi.unstubAllGlobals();
});

describe('shift dialogs mounted once by the layout', () => {
  it('opens the open-shift dialog from the banner when no shift is open', async () => {
    render(Host);
    await fireEvent.click(screen.getAllByRole('button', { name: m.pos_shift_open_cta() })[0]);
    expect(await screen.findByRole('dialog')).toBeTruthy();
    expect(document.querySelectorAll('dialog[data-part="positioner"]')).toHaveLength(2); // open + close, exactly once
  });

  it('opens the close dialog when a shift is open', async () => {
    context.page.data.openShift = openShift;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { status: 500 })),
    );
    render(Host);
    await fireEvent.click(screen.getAllByRole('button', { name: m.pos_shift_close_cta() })[0]);
    const dialog = await screen.findByRole('dialog');
    expect(dialog.getAttribute('data-size')).toBe('lg');
  });

  it('asks for a cash count only when the shift took cash (spec 148 S2)', async () => {
    context.page.data.openShift = openShift;
    const current = (byMethod: Record<string, number>) =>
      new Response(
        JSON.stringify({ shift: openShift.shift, summary: { ...openShift.summary, byMethod } }),
      );
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => current({ card: 30 })),
    );
    render(Host);
    await fireEvent.click(screen.getAllByRole('button', { name: m.pos_shift_close_cta() })[0]);
    await screen.findByRole('dialog');
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByLabelText(m.pos_shift_counted())).toBeNull();

    cleanup();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => current({ cash: 20 })),
    );
    render(Host);
    await fireEvent.click(screen.getAllByRole('button', { name: m.pos_shift_close_cta() })[0]);
    expect(await screen.findByLabelText(m.pos_shift_counted())).toBeTruthy();
  });

  it('shows a method below zero, also when it is disabled, and closes', async () => {
    const posSettings = context.page.data.posSettings;
    const plin = { id: 'plin', label: 'Plin', enabled: false, takesTendered: false };
    context.page.data.posSettings = { methods: [plin, { ...plin, id: 'yape', label: 'Yape' }] };
    context.page.data.openShift = openShift;
    const fetchMock = vi.fn(async (url: string) =>
      Response.json(
        url.endsWith('/current')
          ? { shift: openShift.shift, summary: { ...openShift.summary, byMethod: { plin: -100 } } }
          : { ok: true },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);
    try {
      render(Host);
      await fireEvent.click(screen.getAllByRole('button', { name: m.pos_shift_close_cta() })[0]);
      const dialog = within(await screen.findByRole('dialog'));
      expect((await dialog.findByText('Plin')).parentElement?.textContent).toContain(
        formatMoney(-100),
      );
      expect(dialog.queryByText('Yape')).toBeNull();
      await fireEvent.click(dialog.getByRole('button', { name: m.pos_shift_close_cta() }));
      expect(fetchMock.mock.calls.map(([url]) => url)).toContain('/api/pos/shifts/close');
    } finally {
      context.page.data.posSettings = posSettings;
    }
  });

  it('opens nothing without pos:edit', async () => {
    context.can = false;
    render(Host);
    expect(screen.queryAllByRole('button', { name: m.pos_shift_open_cta() })).toHaveLength(0);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('renders no action buttons without the layout context', () => {
    render(ShiftBanner);
    expect(screen.queryAllByRole('button', { name: m.pos_shift_open_cta() })).toHaveLength(0);
  });
});
