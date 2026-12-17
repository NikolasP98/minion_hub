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

const toast = vi.hoisted(() => ({
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
  toastWarning: vi.fn(),
}));
vi.mock('$lib/state/ui/toast.svelte', async (importOriginal) => ({
  ...(await importOriginal<typeof import('$lib/state/ui/toast.svelte')>()),
  ...toast,
}));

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
  vi.clearAllMocks();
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

  // Owner rule 2026-12-17: "cleared qtys should default to zero".
  it('a cleared quantity saves as 0 and shows 0', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) });
    vi.stubGlobal('fetch', fetchMock);
    const saveStatus = createSaveStatus();
    const { container } = render(SellableWizard, { props: props(saveStatus) });

    const qty = container.querySelector<HTMLInputElement>('.consumption-row input[type="number"]')!;
    await fireEvent.input(qty, { target: { value: '' } });
    await fireEvent.change(qty, { target: { value: '' } });

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(bodies(fetchMock)[0]).toEqual({
      consumption: [{ itemId: 'i1', qtyPerUnit: 0, note: null }],
    });
    await vi.waitFor(() => expect(qty.value).toBe('0'));
    await vi.waitFor(() => expect(saveStatus.status).toBe('saved'));
  });

  it('a negative quantity is clamped to 0 on screen and in the save', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) });
    vi.stubGlobal('fetch', fetchMock);
    const { container } = render(SellableWizard, { props: props() });

    const qty = container.querySelector<HTMLInputElement>('.consumption-row input[type="number"]')!;
    await fireEvent.input(qty, { target: { value: '-2' } });
    await fireEvent.change(qty, { target: { value: '-2' } });

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(bodies(fetchMock)[0]).toEqual({
      consumption: [{ itemId: 'i1', qtyPerUnit: 0, note: null }],
    });
    await vi.waitFor(() => expect(qty.value).toBe('0'));
  });

  it('a non-finite quantity (1e400) saves as 0 like any invalid input', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) });
    vi.stubGlobal('fetch', fetchMock);
    const { container } = render(SellableWizard, { props: props() });

    const qty = container.querySelector<HTMLInputElement>('.consumption-row input[type="number"]')!;
    await fireEvent.input(qty, { target: { value: '1e400' } });
    await fireEvent.change(qty, { target: { value: '1e400' } });

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(bodies(fetchMock)[0]).toEqual({
      consumption: [{ itemId: 'i1', qtyPerUnit: 0, note: null }],
    });
    await vi.waitFor(() => expect(qty.value).toBe('0'));
  });

  // Review r2: the edit route reuses this editor across products. A save queued for P
  // must not run once the editor shows Q, or it would PATCH P with Q's insumos.
  it('a save queued for one product is not sent after switching to another', async () => {
    let releaseFirst!: () => void;
    const fetchMock = vi.fn().mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseFirst = () => resolve({ ok: true, json: async () => ({}) });
        }),
    );
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({}) });
    vi.stubGlobal('fetch', fetchMock);
    const saveStatus = createSaveStatus();
    const base = props(saveStatus);
    const view = render(SellableWizard, { props: base });

    const qtyP = () =>
      view.container.querySelector<HTMLInputElement>('.consumption-row input[type="number"]')!;
    await fireEvent.input(qtyP(), { target: { value: '5' } });
    await fireEvent.change(qtyP(), { target: { value: '5' } });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await fireEvent.input(qtyP(), { target: { value: '7' } }); // queued behind the first save
    await fireEvent.change(qtyP(), { target: { value: '7' } });

    const q = { ...editing, productId: 'prod-2', code: 'Q1', name: 'Otro servicio' };
    await view.rerender({
      ...base,
      editing: q,
      consumption: [...base.consumption, { finProductId: 'prod-2', itemId: 'i2', qtyPerUnit: 9 }],
    });
    await vi.waitFor(() => expect(qtyP().value).toBe('9'));
    releaseFirst();
    await new Promise((r) => setTimeout(r, 50));

    for (const [url, init] of fetchMock.mock.calls) {
      const body = JSON.parse((init as RequestInit).body as string);
      if (String(url).endsWith('/prod-1'))
        expect(body.consumption.map((c: { itemId: string }) => c.itemId)).toEqual(['i1']);
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // P's runs no longer speak for Q's page: no stale "Saving…" or "Saved".
    expect(saveStatus.status).toBe('idle');

    // P's finished save must not become Q's baseline: a refusal on Q rolls back to Q's rows.
    fetchMock.mockResolvedValue({
      ok: false,
      status: 409,
      json: async () => ({ error: 'refused', code: 'package_service_consumption' }),
    });
    await fireEvent.input(qtyP(), { target: { value: '3' } });
    await fireEvent.change(qtyP(), { target: { value: '3' } });
    await vi.waitFor(() => expect(saveStatus.status).toBe('error'));
    expect(String(fetchMock.mock.calls.at(-1)![0])).toMatch(/\/prod-2$/);
    const rowsNow = view.container.querySelectorAll('.consumption-row');
    expect(rowsNow).toHaveLength(1);
    await vi.waitFor(() => expect(qtyP().value).toBe('9'));
  });

  it('a rollback shows stored numbers, not the text that was being typed', async () => {
    let releaseFirst!: () => void;
    const fetchMock = vi.fn().mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseFirst = () => resolve({ ok: true, json: async () => ({}) });
        }),
    );
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({}) });
    vi.stubGlobal('fetch', fetchMock);
    const saveStatus = createSaveStatus();
    const { container } = render(SellableWizard, { props: props(saveStatus) });
    const qty = () =>
      container.querySelector<HTMLInputElement>('.consumption-row input[type="number"]')!;

    await fireEvent.input(qty(), { target: { value: '5' } });
    await fireEvent.change(qty(), { target: { value: '5' } });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    // Still typing (no change event yet) when the queued pick save copies the rows.
    await fireEvent.input(qty(), { target: { value: '' } });
    await pick('Filtro');
    releaseFirst();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(saveStatus.status).toBe('saved'));
    expect(bodies(fetchMock)[1].consumption[0]).toEqual({
      itemId: 'i1',
      qtyPerUnit: 0,
      note: null,
    });

    fetchMock.mockResolvedValue({
      ok: false,
      status: 409,
      json: async () => ({ error: 'refused', code: 'package_service_consumption' }),
    });
    const second = container.querySelectorAll<HTMLInputElement>(
      '.consumption-row input[type="number"]',
    )[1];
    await fireEvent.input(second, { target: { value: '2' } });
    await fireEvent.change(second, { target: { value: '2' } });
    await vi.waitFor(() => expect(saveStatus.status).toBe('error'));
    // The rollback shows what is stored: 0, not the '' the field held mid-typing.
    await vi.waitFor(() => expect(qty().value).toBe('0'));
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

    const { container } = render(SellableWizard, { props: props(saveStatus) });

    await pick('Filtro');

    await vi.waitFor(() => expect(saveStatus.status).toBe('error'));
    expect(saveStatus.message).toMatch(/servicio base|base service/i);
    // Refused before any write: the pick is rolled back, so it never looks stored…
    await vi.waitFor(() => expect(container.querySelectorAll('.consumption-row')).toHaveLength(1));

    // …and the next edit neither re-sends it nor gets refused again.
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({}) });
    const qty = container.querySelector<HTMLInputElement>('.consumption-row input[type="number"]')!;
    await fireEvent.input(qty, { target: { value: '4' } });
    await fireEvent.change(qty, { target: { value: '4' } });
    await vi.waitFor(() => expect(saveStatus.status).toBe('saved'));
    expect(bodies(fetchMock).at(-1)).toEqual({
      consumption: [{ itemId: 'i1', qtyPerUnit: 4, note: null }],
    });
  });

  it('the Save path keeps a package refusal a refusal (Save stays usable)', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 409,
      json: async () => ({ error: 'refused', code: 'package_service_consumption' }),
    });
    vi.stubGlobal('fetch', fetchMock);
    const { saveStatus: _unused, ...rest } = props();
    void _unused;
    render(SellableWizard, { props: { ...rest, presentation: 'modal' as const } });

    const save = await screen.findByRole('button', { name: /^Save$|^Guardar$/i });
    await fireEvent.click(save);

    await vi.waitFor(() => expect(toast.toastError).toHaveBeenCalled());
    const [title, detail] = toast.toastError.mock.calls[0] as [string, string | undefined];
    expect(`${title} ${detail ?? ''}`).toMatch(/servicio base|base service/i);
    await vi.waitFor(() => expect(save.hasAttribute('disabled')).toBe(false));
  });
});
