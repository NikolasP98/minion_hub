// @vitest-environment happy-dom
/**
 * Report 2026-12-17 (FACES, catalog peek): a staff member picked insumos in
 * "Consumo de insumos", saw "Guardado", and nothing was stored. A picked row
 * started with a blank quantity, the autosave left blank rows out of the
 * payload, and the save of the remaining rows reported success.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';

vi.mock('$app/environment', async (importOriginal) => {
  const actual = await importOriginal<typeof import('$app/environment')>();
  return { ...actual, browser: true };
});

const { default: SellableWizard } = await import('./SellableWizard.svelte');
const { createSaveStatus } = await import('$lib/records/save-status.svelte');

// The picker's DataTable only mounts rows with a measured viewport.
beforeAll(() => {
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.tagName === 'TR' ? 44 : 480;
  });
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(800);
});
afterAll(() => vi.restoreAllMocks());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const editing = {
  productId: 'prod-1',
  code: 'AFI1',
  name: 'Afinamiento Facial (individual)',
  category: null,
  unitPrice: 100,
  active: true,
  kind: 'service' as const,
  tags: [],
};

function props(saveStatus = createSaveStatus()) {
  return {
    presentation: 'page' as const,
    open: true,
    stockEnabled: true,
    stockItems: [
      { id: 'i1', code: 'ADX', name: 'Acido Desoxicolico', uom: 'ML' },
      { id: 'i2', code: 'FIL', name: 'Filtro', uom: 'UN' },
    ],
    consumption: [{ finProductId: 'prod-1', itemId: 'i1', qtyPerUnit: 6 }],
    categories: [],
    takenCodes: [],
    editing,
    onSaved: vi.fn(),
    saveStatus,
  };
}

async function pick(name: string) {
  await fireEvent.click(screen.getByRole('button', { name: /^(Add|Agregar)$/ }));
  let row: HTMLElement | undefined;
  await waitFor(() => {
    row = [...document.querySelectorAll<HTMLElement>('tbody tr[data-row-index]')].find((tr) =>
      tr.textContent?.includes(name),
    );
    expect(row).toBeTruthy();
  });
  await fireEvent.click(row!.querySelector<HTMLButtonElement>('.picker-add-row')!);
}

const bodies = (fetchMock: ReturnType<typeof vi.fn>) =>
  fetchMock.mock.calls.map(([, init]) => JSON.parse((init as RequestInit).body as string));

describe('SellableWizard: adding an insumo stores it', () => {
  it('a picked item is sent in the consumption PATCH right away', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) });
    vi.stubGlobal('fetch', fetchMock);
    render(SellableWizard, { props: props() });
    // Opening the editor is not an edit: no save may fire before the pick.
    await new Promise((r) => setTimeout(r, 50));
    expect(fetchMock).not.toHaveBeenCalled();

    await pick('Filtro');

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(bodies(fetchMock)[0]).toEqual({
      consumption: [
        { itemId: 'i1', qtyPerUnit: 6, note: null },
        { itemId: 'i2', qtyPerUnit: 1, note: null },
      ],
    });
  });

  it('a row with no quantity is never reported saved', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) });
    vi.stubGlobal('fetch', fetchMock);
    const saveStatus = createSaveStatus();
    const { container } = render(SellableWizard, { props: props(saveStatus) });

    const qty = container.querySelector<HTMLInputElement>('.consumption-row input[type="number"]')!;
    await fireEvent.input(qty, { target: { value: '' } });
    await fireEvent.change(qty, { target: { value: '' } });

    await vi.waitFor(() => expect(saveStatus.status).toBe('error'));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a refused insumo (package rule) shows the reason, not "saved"', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 409,
      json: async () => ({
        error: 'a package does not re-declare the consumption of a service it includes',
        code: 'package_service_consumption',
      }),
    });
    vi.stubGlobal('fetch', fetchMock);
    const saveStatus = createSaveStatus();
    render(SellableWizard, { props: props(saveStatus) });

    await pick('Filtro');

    await vi.waitFor(() => expect(saveStatus.status).toBe('error'));
    expect(saveStatus.message).toMatch(/servicio base|base service/i);
  });
});
