// @vitest-environment happy-dom
import { cleanup, configure, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as m from '$lib/paraglide/messages';
import { page } from '../../../../../tests/fixtures/pending-submission/page.svelte';
import { formatMoney } from '$lib/utils/format';
import { openShift, posSettings, sellables, sellData } from '$lib/stories/Layouts/_fixtures/pos';
import PageBody from './PageBody.svelte';

vi.mock('$app/environment', async (original) => ({
  ...(await original<typeof import('$app/environment')>()),
  browser: true,
}));
vi.mock(
  '$app/state',
  async () => import('../../../../../tests/fixtures/pending-submission/page.svelte'),
);
vi.mock('$app/navigation', () => ({
  invalidate: vi.fn(),
  afterNavigate: vi.fn(),
  beforeNavigate: vi.fn(),
  goto: async (path: string) => {
    page.url = new URL(path, 'http://localhost');
  },
}));
const toastErrorMock = vi.hoisted(() => vi.fn());
vi.mock('$lib/state/ui/toast.svelte', async (original) => ({
  ...(await original<typeof import('$lib/state/ui/toast.svelte')>()),
  toastError: toastErrorMock,
}));
vi.mock('@sentry/sveltekit', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
// No plan is being opened; happy-dom has no IndexedDB to read that from.
vi.mock('$lib/components/pos/plan-open-persistence', async (original) => ({
  ...(await original<typeof import('$lib/components/pos/plan-open-persistence')>()),
  observePendingPlanOperation: (_: unknown, publish: (value: unknown) => void) => {
    publish({ status: 'ready', record: null });
    return () => {};
  },
}));

// Mounting the whole page is slow on a busy machine.
configure({ asyncUtilTimeout: 5_000 });

const account = (plans: unknown[]) =>
  Response.json({ clientKey: 'party:party-a', balance: 0, grants: [], plans });
const openPlan = {
  plan: { id: 'plan-a', title: 'Fixture plan', productId: null, currency: 'PEN', status: 'open' },
  remaining: 60,
  nextDue: { dueOn: '2026-12-31', amount: 60 },
  scheduleIssue: null,
};

beforeEach(() => {
  localStorage.setItem(
    'pos-cart-org-a',
    JSON.stringify([
      {
        productId: 'plan:plan-a',
        kind: 'service',
        qty: 1,
        unitPrice: 60,
        discount: 0,
        bookingId: null,
        redemptionId: null,
        planId: 'plan-a',
      },
    ]),
  );
  localStorage.setItem(
    'pos-customer-org-a',
    JSON.stringify({
      partyId: 'party-a',
      customerName: 'Fixture client',
      customerPhone: null,
      customerDocNumber: null,
    }),
  );
  page.url = new URL('http://localhost/pos/sell?step=pay');
  Object.assign(page.data, { openShift });
});
afterEach(() => {
  cleanup();
  toastErrorMock.mockClear();
  localStorage.clear();
  vi.unstubAllGlobals();
});

it('frees the till after a restored installment was paid elsewhere and is removed', async () => {
  let paidElsewhere = false;
  const accountReads = vi.fn();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/api/pos/accounts/')) {
        accountReads();
        return account(paidElsewhere ? [] : [openPlan]);
      }
      if (url.includes('/api/pos/tickets') && init?.method === 'POST') {
        paidElsewhere = true;
        return Response.json({ code: 'plan_settled' }, { status: 409 });
      }
      return Response.json([]);
    }),
  );
  render(PageBody, {
    data: sellData,
    posSettings: { ...posSettings, paymentPolicyRevision: 'a'.repeat(64) },
  });

  // A method fills in what is left to pay, so the cart must be restored first.
  await screen.findByRole('button', {
    name: m.pos_charge_blocked_remaining({ amount: formatMoney(60) }),
  });
  await fireEvent.click(screen.getByRole('button', { name: /Tarjeta/ }));
  const readsBefore = accountReads.mock.calls.length;
  await fireEvent.click(await screen.findByRole('button', { name: m.pos_pay_finish() }));
  await waitFor(() => expect(accountReads).toHaveBeenCalledTimes(readsBefore + 1));
  // The refused charge has ended: the till still shows the cart, not a failed restore.
  await waitFor(() => {
    expect(screen.queryByText(m.pos_plan_cart_restore_failed())).toBeNull();
    const finish = screen.getByRole('button', { name: m.pos_pay_finish() });
    expect((finish as HTMLButtonElement).disabled).toBe(false);
  });

  await fireEvent.click(screen.getByRole('button', { name: m.pos_pay_back() }));
  await fireEvent.click(await screen.findByTitle(m.common_remove()));
  expect(await screen.findByRole('button', { name: m.pos_charge_blocked_empty() })).toBeTruthy();
}, 30_000);

it('removes a restored installment whose plan is already paid and keeps the other lines', async () => {
  const product = sellables.find((sellable) => sellable.code === 'SPF50')!;
  const [installment] = JSON.parse(localStorage.getItem('pos-cart-org-a')!);
  localStorage.setItem(
    'pos-cart-org-a',
    JSON.stringify([
      installment,
      {
        ...installment,
        productId: product.productId,
        kind: 'product',
        unitPrice: product.unitPrice,
        planId: null,
      },
    ]),
  );
  page.url = new URL('http://localhost/pos/sell');
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) =>
      String(input).includes('/api/pos/accounts/') ? account([]) : Response.json([]),
    ),
  );
  render(PageBody, { data: sellData, posSettings });

  await fireEvent.click(await screen.findByRole('button', { name: m.pos_plan_cart_discard() }));
  const charge = await screen.findByRole('button', {
    name: m.pos_pay_charge_amount({ amount: formatMoney(product.unitPrice) }),
  });
  expect((charge as HTMLButtonElement).disabled).toBe(false);
  await waitFor(() =>
    expect(JSON.parse(localStorage.getItem('pos-cart-org-a')!)).toMatchObject([
      { productId: product.productId, planId: null },
    ]),
  );
}, 30_000);

/** Three equal parts of 60: the amount due is the same before and after one is paid. */
const planLeft = (remaining: number) => ({ ...openPlan, remaining });
function storeInstallmentSeenAt(planRemaining: number) {
  const [installment] = JSON.parse(localStorage.getItem('pos-cart-org-a')!);
  localStorage.setItem('pos-cart-org-a', JSON.stringify([{ ...installment, planRemaining }]));
}

it('sends the balance an installment was added at and explains a part charged in another tab', async () => {
  storeInstallmentSeenAt(180);
  let paidElsewhere = false;
  const charges: Array<{ lines: unknown[] }> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/api/pos/accounts/')) return account([planLeft(paidElsewhere ? 120 : 180)]);
      if (url.includes('/api/pos/tickets') && init?.method === 'POST') {
        paidElsewhere = true;
        charges.push(JSON.parse(String(init.body)));
        return Response.json({ code: 'plan_balance_changed' }, { status: 409 });
      }
      return Response.json([]);
    }),
  );
  render(PageBody, {
    data: sellData,
    posSettings: { ...posSettings, paymentPolicyRevision: 'a'.repeat(64) },
  });
  await screen.findByRole('button', {
    name: m.pos_charge_blocked_remaining({ amount: formatMoney(60) }),
  });
  await fireEvent.click(screen.getByRole('button', { name: /Tarjeta/ }));
  await fireEvent.click(await screen.findByRole('button', { name: m.pos_pay_finish() }));
  await waitFor(() => expect(toastErrorMock).toHaveBeenCalled());
  expect(charges).toHaveLength(1);
  expect(charges[0]!.lines).toMatchObject([{ planId: 'plan-a', planRemaining: 180 }]);
  expect(JSON.stringify(toastErrorMock.mock.calls[0])).toContain(m.pos_plan_balance_changed_err());
}, 30_000);

it('does not restore an installment whose charge went through before the page was reloaded', async () => {
  storeInstallmentSeenAt(180);
  page.url = new URL('http://localhost/pos/sell');
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) =>
      String(input).includes('/api/pos/accounts/') ? account([planLeft(120)]) : Response.json([]),
    ),
  );
  render(PageBody, { data: sellData, posSettings });
  const discard = await screen.findByRole('button', { name: m.pos_plan_cart_discard() });
  expect(discard.closest('[role=status]')?.textContent).toContain(m.pos_plan_cart_maybe_sold());
  await fireEvent.click(discard);
  expect(await screen.findByRole('button', { name: m.pos_charge_blocked_empty() })).toBeTruthy();
}, 30_000);

it('does not suggest a recorded sale when the account could not be read', async () => {
  storeInstallmentSeenAt(180);
  page.url = new URL('http://localhost/pos/sell');
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) =>
      String(input).includes('/api/pos/accounts/')
        ? new Response(null, { status: 503 })
        : Response.json([]),
    ),
  );
  render(PageBody, { data: sellData, posSettings });
  const discard = await screen.findByRole('button', { name: m.pos_plan_cart_discard() });
  expect(discard.closest('[role=status]')?.textContent).toContain(m.pos_plan_cart_restore_failed());
}, 30_000);
