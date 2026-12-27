// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import ReservationWarning from './ReservationWarning.svelte';

vi.mock('$app/environment', async (importOriginal) => ({
  ...(await importOriginal<typeof import('$app/environment')>()),
  browser: true,
}));

const line = (over = {}) => ({ sellable: { kind: 'service', productId: 'p1' }, ...over });
const cart = { partyId: 'c1', lines: [line()] };
const reservation = {
  amount: 100,
  currency: 'PEN',
  paidAt: '2026-12-17T15:00:00Z',
  visitAt: '2026-12-28T16:00:00Z' as string | null,
};
const serve = (body: unknown, ok = true) => {
  const fetcher = vi.fn(async (_url: string, _init?: RequestInit) => ({
    ok,
    json: async () => body,
  }));
  vi.stubGlobal('fetch', fetcher);
  return fetcher;
};
const mount = () =>
  render(ReservationWarning, { timeZone: 'America/Lima' }) as unknown as {
    component: { passes: (c: unknown) => Promise<boolean> };
  };

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('names the earlier reservation, and charging anyway lets the sale go on without asking twice', async () => {
  const fetcher = serve({ reservation });
  const { component } = mount();
  const going = component.passes(cart);
  const dialog = await screen.findByRole('alertdialog');
  expect(dialog.textContent).toMatch(/28.*11:00/);
  expect(dialog.textContent).toMatch(/S\/\s?100\.00/);
  expect(dialog.textContent).toMatch(/17/);
  await fireEvent.click(screen.getByRole('button', { name: 'Charge anyway' }));
  expect(await going).toBe(true);
  expect(await component.passes(cart)).toBe(true);
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it('cancel stops the charge, and the next attempt asks again', async () => {
  serve({ reservation: { ...reservation, visitAt: null } });
  const { component } = mount();
  for (let i = 0; i < 2; i += 1) {
    const going = component.passes(cart);
    await fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(await going).toBe(false);
  }
  const going = component.passes(cart);
  // Escape on a native dialog.
  await fireEvent(
    await screen.findByRole('alertdialog'),
    new Event('cancel', { cancelable: true }),
  );
  expect(await going).toBe(false);
});

it('never stops a sale when the check fails, and skips carts it does not apply to', async () => {
  const { component } = mount();
  serve({}, false);
  expect(await component.passes(cart)).toBe(true);
  vi.stubGlobal('fetch', () => Promise.reject(new DOMException('slow', 'TimeoutError')));
  expect(await component.passes(cart)).toBe(true);
  const fetcher = serve({ reservation });
  for (const c of [
    { ...cart, partyId: null },
    { ...cart, lines: [line({ planId: 'plan' })] },
    { ...cart, lines: [line({ redemptionId: 'r' })] },
    { ...cart, lines: [line({ sellable: { kind: 'product', productId: 'p1' } })] },
  ])
    expect(await component.passes(c)).toBe(true);
  expect(fetcher).not.toHaveBeenCalled();
});
