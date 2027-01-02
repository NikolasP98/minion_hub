// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import type { PageData as LoadedPageData } from './$types';
import type { Granted } from '$lib/permissions';
import * as m from '$lib/paraglide/messages';

type PageData = Granted<LoadedPageData['pos']>;

const invalidate = vi.fn().mockResolvedValue(undefined);
vi.mock('$app/navigation', () => ({ invalidate }));
vi.mock('$lib/access/can.svelte', () => ({ canAct: () => true }));

const { default: SettingsPage } = await import('./PageBody.svelte');

const baseSettings = {
  methods: [
    {
      id: 'cash',
      label: 'Cash',
      enabled: true,
      takesTendered: true,
      drawsOnCredit: false,
      requiresCreditDecision: false,
      sunat: true,
    },
  ],
  currency: 'JPY',
  currencyIssue: 'unsupported_pos_currency' as const,
  supportedCurrencies: ['PEN', 'USD'] as const,
  paymentPolicyRevision: 'a'.repeat(64),
  requireCustomer: false,
  allowPriceOverride: true,
  emission: { mode: 'off' as const, docTypeDefault: '03' as const },
  requirements: { identityDocument: 'off' as const, phone: 'off' as const },
};

beforeEach(() => invalidate.mockClear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('POS settings currency policy', () => {
  it('shows an unsupported legacy currency and requires a server-supported replacement', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        settings: { ...baseSettings, currency: 'PEN', currencyIssue: null },
      }),
    } as Response);
    vi.stubGlobal('fetch', fetchMock);
    const data = { settings: baseSettings, series: [] } as unknown as PageData;
    const view = render(SettingsPage, { props: { data } });
    const currency = view.getByRole('combobox', { name: 'POS currency' }) as HTMLSelectElement;
    const save = view.getAllByRole('button', { name: 'Save methods' })[0] as HTMLButtonElement;

    expect(currency.value).toBe('JPY');
    expect(view.getByText(/Choose a supported two-decimal currency/)).toBeTruthy();
    expect(save.disabled).toBe(true);

    await fireEvent.change(currency, { target: { value: 'PEN' } });
    await waitFor(() => expect(save.disabled).toBe(false));
    await fireEvent.click(save);

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(JSON.parse(String(init.body))).toMatchObject({ currency: 'PEN' });
  });

  it('retains an unresolved legacy credit decision and writes an explicit resolution', async () => {
    const unresolved = {
      ...baseSettings,
      currency: 'PEN',
      currencyIssue: null,
      methods: [
        {
          ...baseSettings.methods[0],
          takesTendered: false,
          drawsOnCredit: null,
          requiresCreditDecision: true,
        },
      ],
    };
    const saved = {
      ...unresolved,
      methods: [
        {
          ...unresolved.methods[0],
          drawsOnCredit: false,
          requiresCreditDecision: false,
        },
      ],
    };
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ settings: saved }),
    } as Response);
    vi.stubGlobal('fetch', fetchMock);
    const view = render(SettingsPage, {
      props: { data: { settings: unresolved, series: [] } as unknown as PageData },
    });
    const methodsSave = view.getAllByRole('button', {
      name: 'Save methods',
    })[0] as HTMLButtonElement;
    const credit = view.getByRole('combobox', { name: 'Stored value' }) as HTMLSelectElement;

    expect(credit.value).toBe('');
    expect(methodsSave.disabled).toBe(true);
    expect(credit.getAttribute('aria-invalid')).toBe('true');
    expect(credit.getAttribute('aria-describedby')).toBeTruthy();

    await fireEvent.change(credit, { target: { value: 'external' } });
    await waitFor(() => expect(methodsSave.disabled).toBe(false));
    await fireEvent.click(methodsSave);

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const body = JSON.parse(String((fetchMock.mock.calls[0]?.[1] as RequestInit).body));
    expect(body.methods[0]).toMatchObject({ id: 'cash', drawsOnCredit: false });
  });

  it('omits methods from unrelated policy saves even while a credit decision is unresolved', async () => {
    const unresolved = {
      ...baseSettings,
      methods: [
        {
          ...baseSettings.methods[0],
          drawsOnCredit: null,
          requiresCreditDecision: true,
        },
      ],
    };
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ settings: unresolved }),
    } as Response);
    vi.stubGlobal('fetch', fetchMock);
    const view = render(SettingsPage, {
      props: { data: { settings: unresolved, series: [] } as unknown as PageData },
    });
    // The emission card's Save is the generic "Save" (methods keep their own
    // "Save methods"; requirements autosave and have no button).
    await fireEvent.click(view.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const body = JSON.parse(String((fetchMock.mock.calls[0]?.[1] as RequestInit).body));
    expect(body).not.toHaveProperty('methods');
    expect(body).not.toHaveProperty('currency');
    // requirements now autosave independently (createAutosave per kind) —
    // the policy button only carries emission settings.
    expect(body).not.toHaveProperty('requirements');
    expect(body).toHaveProperty('emission');
  });

  it('blocks a wallet-credit method that also accepts tendered cash', async () => {
    const data = {
      settings: { ...baseSettings, currency: 'PEN', currencyIssue: null },
      series: [],
    } as unknown as PageData;
    const view = render(SettingsPage, { props: { data } });
    const credit = view.getByRole('combobox', { name: 'Stored value' });
    const methodsSave = view.getAllByRole('button', {
      name: 'Save methods',
    })[0] as HTMLButtonElement;

    await fireEvent.change(credit, { target: { value: 'wallet' } });
    expect(methodsSave.disabled).toBe(true);
    expect(credit.getAttribute('aria-invalid')).toBe('true');
    expect(credit.getAttribute('aria-describedby')).toBeTruthy();
  });
});

describe('POS settings days to void a sale', () => {
  it('shows the days, refuses what is not a whole number up to 365, and saves only the days', async () => {
    const settings = {
      ...baseSettings,
      currency: 'PEN',
      currencyIssue: null,
      voidWindowDays: 7,
      updatedAt: '2026-12-01T00:00:00.000Z',
    };
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
      Response.json({ settings: { ...settings, voidWindowDays: 0 } }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const data = { settings, series: [] } as unknown as PageData;
    const view = render(SettingsPage, { props: { data } });
    const days = view.getByRole('textbox', { name: 'Days to void a sale' }) as HTMLInputElement;
    const save = view.getByRole('button', {
      name: 'Save: Days to void a sale',
    }) as HTMLButtonElement;
    expect(days.value).toBe('7');
    expect(save.disabled).toBe(true); // nothing changed yet
    for (const value of ['', '366', '1.5', '-1', 'x']) {
      await fireEvent.input(days, { target: { value } });
      expect(save.disabled).toBe(true);
    }
    await fireEvent.input(days, { target: { value: '0' } });
    await fireEvent.click(save);
    await waitFor(() => expect(invalidate).toHaveBeenCalledWith('pos:settings'));
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]!.body))).toEqual({
      voidWindowDays: 0,
      expectedUpdatedAt: '2026-12-01T00:00:00.000Z',
    });
  });

  it('explains an empty or wrong number at the field, and an outdated page after a save', async () => {
    const settings = {
      ...baseSettings,
      currency: 'PEN',
      currencyIssue: null,
      voidWindowDays: 7,
      updatedAt: '2026-12-01T00:00:00.000Z',
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ error: 'stale' }, { status: 409 })),
    );
    const props = (voidWindowDays: number) => ({
      data: { settings: { ...settings, voidWindowDays }, series: [] } as unknown as PageData,
    });
    const view = render(SettingsPage, { props: props(7) });
    const days = view.getByRole('textbox', { name: 'Days to void a sale' }) as HTMLInputElement;
    const described = () =>
      days
        .getAttribute('aria-describedby')!
        .split(' ')
        .map((id) => document.getElementById(id)!.textContent)
        .join(' ');
    expect(described()).toContain(m.pos_sale_void_window_help());
    for (const value of ['', '366']) {
      await fireEvent.input(days, { target: { value } });
      expect(days.getAttribute('aria-invalid')).toBe('true');
      expect(described()).toContain(m.pos_sale_void_window_err());
    }
    await fireEvent.input(days, { target: { value: '3' } });
    expect(described()).not.toContain(m.pos_sale_void_window_err());
    invalidate.mockImplementationOnce(async () => {
      await view.rerender(props(30));
    });
    await fireEvent.click(view.getByRole('button', { name: 'Save: Days to void a sale' }));
    expect(await view.findByText(m.pos_sale_void_window_stale())).toBeTruthy();
    expect(days.value).toBe('30');
  });
});
