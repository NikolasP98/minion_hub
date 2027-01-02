// @vitest-environment happy-dom
/**
 * Spec 116 slice 1 (FR-013) — the complete dialog cannot be confirmed before
 * its consumption rows are on screen: confirm stays off while they load, and a
 * failed read is an error with a retry, never an empty "no defaults" list.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { tick } from 'svelte';
import { assertPattern } from '$lib/a11y/assert-pattern';
import ConsumptionConfirmDialog from './ConsumptionConfirmDialog.svelte';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

/** `GET …/[id]/complete`: rows and revision from one server snapshot. */
const preview = (over: Record<string, unknown> = {}) =>
  Response.json({
    completionRevision: 'c1.rev',
    issuedAtSale: null,
    accruals: [],
    defaults: [],
    ...over,
  });
const row = (itemId: string, itemName: string, over: Record<string, unknown> = {}) => ({
  itemId,
  itemName,
  uom: 'unit',
  consumptionUom: null,
  unitsPerStockUom: null,
  subunitsPerStockUom: null,
  diagramEnabled: false,
  ...over,
});
const isPost = (init?: RequestInit) => init?.method === 'POST';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const confirmButton = (view: {
  getByRole: (role: 'button', options: { name: string }) => HTMLElement;
}) => view.getByRole('button', { name: 'Mark completed' }) as HTMLButtonElement;

describe('ConsumptionConfirmDialog waits for its rows (spec 116 FR-013)', () => {
  it('renders a covered default-only item without an editor and sends it as stock intent', async () => {
    const itemId = '30000000-0000-4000-8000-000000000001';
    const countId = '30000000-0000-4000-8000-000000000002';
    const oncompleted = vi.fn();
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      if (!isPost(init))
        return preview({
          defaults: [row(itemId, 'Dysport', { qtyPerUnit: 6 })],
          checkpoints: {
            [itemId]: {
              countId,
              humanId: 'CNT-TEST',
              countedAt: '2026-11-18T21:00:00.000Z',
              timeZone: 'America/Lima',
            },
          },
        });
      return Response.json({ ok: true, entryId: 'movement', stockWarning: null });
    });
    const view = render(ConsumptionConfirmDialog, {
      bookingId: 'b1',
      productId: 'p1',
      onclose: () => {},
      oncompleted,
      fetcher,
    });
    await view.findByText(/No stock deduction for Dysport/);
    expect(view.queryByRole('spinbutton', { name: 'Dysport' })).toBeNull();
    await fireEvent.click(confirmButton(view));
    await waitFor(() => expect(oncompleted).toHaveBeenCalledOnce());
    const [, request] = fetcher.mock.calls.find(([, init]) => isPost(init)) ?? [];
    expect(JSON.parse(String(request?.body))).toEqual({
      completionRevision: 'c1.rev',
      lines: [{ itemId, qty: 6, qtyConsumption: 6 }],
      expectedCheckpointItems: [itemId],
    });
  });
  it('confirm is disabled while the rows load and sends nothing', async () => {
    const accruals = deferred<Response>();
    const posts: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === 'POST') {
          posts.push(url);
          return Response.json({ ok: true, stockWarning: null });
        }
        if (url.endsWith('/complete')) return accruals.promise;
        throw new Error(`unexpected read ${url}`);
      }),
    );
    const view = render(ConsumptionConfirmDialog, {
      bookingId: 'b1',
      onclose: () => {},
      oncompleted: () => {},
    });

    const button = confirmButton(view);
    expect(button.disabled).toBe(true);
    await fireEvent.click(button);
    expect(posts).toEqual([]);

    accruals.resolve(preview());
    await waitFor(() => expect(confirmButton(view).disabled).toBe(false));
  });

  it('a failed read shows an error with Retry and keeps confirm disabled', async () => {
    let fail = true;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/complete')) {
          if (fail) throw new TypeError('Failed to fetch');
          return preview();
        }
        throw new Error(`unexpected read ${url}`);
      }),
    );
    const view = render(ConsumptionConfirmDialog, {
      bookingId: 'b1',
      productId: 'p1',
      onclose: () => {},
      oncompleted: () => {},
    });

    const retry = await view.findByRole('button', { name: 'Retry' });
    expect(view.queryByText('No stock defaults for this service.')).toBeNull();
    expect(confirmButton(view).disabled).toBe(true);

    fail = false;
    await fireEvent.click(retry);
    await waitFor(() => expect(confirmButton(view).disabled).toBe(false));
    expect(view.queryByRole('button', { name: 'Retry' })).toBeNull();
  });
});

describe('ConsumptionConfirmDialog: supplies already out with the sale (spec 133, coordinator C1)', () => {
  it('keeps the marked dialog named, modal, and dismissible from the keyboard', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        preview({
          issuedAtSale: { humanId: 'POS-2026-00161' },
          checkpoints: { ignored: 'sale provenance is authoritative before checkpoint parsing' },
        }),
      ),
    );
    const opener = document.createElement('button');
    opener.textContent = 'Complete appointment';
    document.body.append(opener);
    opener.focus();
    try {
      const view = render(ConsumptionConfirmDialog, {
        bookingId: 'b1',
        onclose: vi.fn(),
        oncompleted: vi.fn(),
      });
      await view.findByText('Supplies already left with sale POS-2026-00161.');
      const dialog = view.getByRole('dialog');
      await assertPattern(dialog, 'dialog', {
        opener,
        press: async (key) => {
          if (key !== 'Escape') return;
          // Happy DOM does not turn Escape into a native dialog cancel event.
          dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
          await tick();
          dialog.querySelector('.dialog-content')?.dispatchEvent(new Event('animationend'));
          await tick();
        },
      });
    } finally {
      opener.remove();
    }
  });

  it.each([true, false])(
    'posts no recipe lines once a sale issued them (defaults available: %s)',
    async (hasDefaults) => {
      const posts: { url: string; body: unknown }[] = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          if (init?.method === 'POST') {
            posts.push({ url, body: JSON.parse(String(init.body)) });
            return Response.json({ ok: true, stockWarning: null });
          }
          // The service's default recipe: must NOT be offered for issue again.
          return preview({
            issuedAtSale: { humanId: 'POS-2026-00161' },
            defaults: hasDefaults ? [row('i1', 'Toxina', { qtyPerUnit: 1 })] : [],
          });
        }),
      );
      const view = render(ConsumptionConfirmDialog, {
        bookingId: 'b1',
        productId: 'p1',
        onclose: () => {},
        oncompleted: () => {},
      });

      await view.findByText('Supplies already left with sale POS-2026-00161.');
      expect(view.queryByText('Toxina')).toBeNull();
      expect(view.queryByText('No stock defaults for this service.')).toBeNull();

      await fireEvent.click(confirmButton(view));
      await waitFor(() => expect(posts).toHaveLength(1));
      expect(posts[0]).toEqual({
        url: '/api/scheduling/bookings/b1/complete',
        body: { completionRevision: 'c1.rev', lines: null },
      });
    },
  );
});

describe('ConsumptionConfirmDialog: completion freshness', () => {
  it('a 409 completion_stale keeps the old rows unsent, asks for a reload, and only the reloaded revision posts', async () => {
    const posts: { url: string; body: { completionRevision: string; lines: unknown } }[] = [];
    let served = 'A';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (isPost(init)) {
          const body = JSON.parse(String(init?.body));
          posts.push({ url, body });
          if (body.completionRevision !== `c1.${served}`)
            return Response.json(
              { error: 'completion_stale', message: 'changed' },
              { status: 409 },
            );
          return Response.json({ ok: true, entryId: 'e1', stockWarning: null });
        }
        return preview({
          completionRevision: `c1.${served}`,
          accruals: [row(`item-${served}`, `Filler ${served}`, { qtyConsumption: 1 })],
        });
      }),
    );
    const oncompleted = vi.fn();
    const view = render(ConsumptionConfirmDialog, {
      bookingId: 'b1',
      onclose: () => {},
      oncompleted,
    });
    await view.findByText('Filler A');
    served = 'B'; // a service correction commits while the dialog is open
    await fireEvent.click(view.getByRole('button', { name: 'Complete & post stock' }));
    const alert = await view.findByRole('alert');
    expect(alert.textContent).toContain('changed since it was shown');
    expect(oncompleted).not.toHaveBeenCalled();
    expect(
      (view.getByRole('button', { name: 'Complete & post stock' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(posts).toHaveLength(1); // never re-sent under a newer revision

    await fireEvent.click(view.getByRole('button', { name: 'Retry' }));
    await view.findByText('Filler B');
    expect(view.queryByText('Filler A')).toBeNull();
    await fireEvent.click(view.getByRole('button', { name: 'Complete & post stock' }));
    await waitFor(() => expect(oncompleted).toHaveBeenCalledOnce());
    expect(posts.map((p) => p.body)).toEqual([
      { completionRevision: 'c1.A', lines: [{ itemId: 'item-A', qty: 1, qtyConsumption: 1 }] },
      { completionRevision: 'c1.B', lines: [{ itemId: 'item-B', qty: 1, qtyConsumption: 1 }] },
    ]);
  });

  /** A two-service visit whose POST answers `reply`. */
  function visit(reply: () => Response) {
    const posts: { url: string; body: unknown }[] = [];
    const reads: string[] = [];
    const oncompleted = vi.fn();
    const onclose = vi.fn();
    const view = render(ConsumptionConfirmDialog, {
      bookingId: 'm1',
      members: [
        { bookingId: 'm1', productId: null, title: 'Control' },
        { bookingId: 'm2', productId: null, title: 'Lips' },
      ],
      apiBase: '/api/pos/appointments',
      onclose,
      oncompleted,
      fetcher: async (input, init) => {
        const url = String(input);
        if (isPost(init)) {
          posts.push({ url, body: JSON.parse(String(init?.body)) });
          return reply();
        }
        reads.push(url);
        const id = url.split('/').at(-2);
        return preview({
          completionRevision: `c1.${id}`,
          accruals: [
            row(`item-${id}`, `Item ${id}`, {
              qtyConsumption: 20,
              consumptionUom: 'ml',
              unitsPerStockUom: 100,
            }),
          ],
        });
      },
    });
    const post = async () => {
      await view.findByText('Item m2');
      await fireEvent.click(view.getByRole('button', { name: 'Complete & post stock' }));
    };
    return { view, posts, reads, post, oncompleted, onclose };
  }

  it('a visit sends one request with the revision and rows of every service', async () => {
    const v = visit(() => Response.json({ ok: true, entryId: 'e1', stockWarning: null }));
    await v.post();
    await waitFor(() => expect(v.oncompleted).toHaveBeenCalledOnce());
    // The second service is read after the first: a sale they share is not proposed twice.
    expect(v.reads).toEqual([
      '/api/pos/appointments/m1/complete',
      '/api/pos/appointments/m2/complete?after=m1',
    ]);
    const service = (id: string) => ({
      bookingId: id,
      completionRevision: `c1.${id}`,
      lines: [{ itemId: `item-${id}`, qty: 0.2, qtyConsumption: 20 }],
    });
    expect(v.posts).toEqual([
      {
        url: '/api/pos/appointments/m1/complete',
        body: { services: [service('m1'), service('m2')] },
      },
    ]);
    expect(v.onclose).toHaveBeenCalledOnce();
  });

  it('a short service completes with the visit and the warning names it and its supply', async () => {
    const short = {
      bookingId: 'm2',
      code: 'negative_stock',
      message: 'insufficient stock',
      draft: true,
      items: [{ itemName: 'Item m2', unit: 'ml', needed: 20, left: 5, deducted: 0, missing: 20 }],
    };
    const v = visit(() =>
      Response.json({ ok: true, entryId: 'e1', stockWarning: short, stockWarnings: [short] }),
    );
    await v.post();
    await waitFor(() => expect(v.oncompleted).toHaveBeenCalledOnce());
    expect(v.oncompleted.mock.calls[0]![0].stockWarning.message).toBe(
      'Lips: not enough Item m2. It needs 20 ml and 5 ml were left. It was completed, but its supplies did not leave stock: its stock entry is a draft.',
    );
    expect(v.onclose).toHaveBeenCalledOnce();
  });

  it.each([
    ['one service', 'm2', 'Lips: '],
    ['another', 'm1', 'Control: '],
  ])(
    'says what was left, deducted and missing for each short supply: %s',
    async (_name, bookingId, title) => {
      const vial = { itemName: 'Vial', unit: 'unit', needed: 3, left: 2, deducted: 2, missing: 1 };
      // Less than a hundredth, and less than the 4 places shown: neither reads as 0.
      const gel = { itemName: 'Gel', unit: 'ml', needed: 5.004, left: 5, deducted: 5 };
      const short = {
        bookingId,
        code: 'negative_stock',
        message: 'server text',
        items: [
          vial,
          { ...gel, missing: 0.004 },
          { ...gel, itemName: 'Oil', needed: 5.00004, missing: 0.00004 },
        ],
      };
      const v = visit(() =>
        Response.json({ ok: true, entryId: 'e1', stockWarning: short, stockWarnings: [short] }),
      );
      await v.post();
      await waitFor(() => expect(v.oncompleted).toHaveBeenCalledOnce());
      expect(v.oncompleted.mock.calls[0]![0].stockWarning.message).toBe(
        `${title}Vial: needs 3 unit, 2 left in stock. 2 deducted, 1 missing. Gel: needs 5.004 ml, 5 left in stock. 5 deducted, 0.004 missing. Oil: needs 5 ml, 5 left in stock. 5 deducted, 0.00004 missing.`,
      );
    },
  );

  it('a refused visit names the service and the reason, and stays open', async () => {
    const v = visit(() =>
      Response.json(
        { error: 'completion_blocked', bookingId: 'm2', message: 'the warehouse is archived.' },
        { status: 409 },
      ),
    );
    await v.post();
    const alert = await v.view.findByRole('alert');
    expect(alert.textContent?.replace(/\s+/g, ' ').trim()).toBe(
      'Lips: the warehouse is archived. No service was completed and no stock was used.',
    );
    expect(v.oncompleted).not.toHaveBeenCalled();
    expect(v.onclose).not.toHaveBeenCalled();
    expect(
      (v.view.getByRole('button', { name: 'Complete & post stock' }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it('a stale visit names the service that changed and asks for a reload', async () => {
    const v = visit(() =>
      Response.json({ error: 'completion_stale', bookingId: 'm2' }, { status: 409 }),
    );
    await v.post();
    expect((await v.view.findByRole('alert')).textContent).toMatch(
      /Lips:\s+This appointment changed/,
    );
    expect(v.view.getByRole('button', { name: 'Retry' })).toBeTruthy();
  });
});

describe('ConsumptionConfirmDialog drawn inside a page', () => {
  it('has no dialog and no Cancel, and adds the host line under a row', async () => {
    const fetcher = vi.fn<typeof fetch>(async () =>
      preview({ warehouseId: 'w1', defaults: [row('i1', 'Syringe', { qtyPerUnit: 1 })] }),
    );
    const { default: Frame } = await import('./__fixtures__/ConsumptionFrame.svelte');
    const view = render(Frame, { fetcher });
    expect(await view.findByText('Syringe at w1')).toBeTruthy();
    expect(view.queryByRole('dialog')).toBeNull();
    expect(view.queryByRole('button', { name: 'Cancel' })).toBeNull();
    expect(view.getByRole('button', { name: 'Complete & post stock' })).toBeTruthy();
  });
});

describe('a sale of more than one unit', () => {
  it('starts at the proposed quantity, says why, and stays editable', async () => {
    const fetcher = vi.fn<typeof fetch>(async (_url, init) =>
      isPost(init)
        ? Response.json({ ok: true, entryId: 'e', stockWarning: null })
        : preview({
            accruals: [row('i1', 'Filler', { qtyConsumption: 1 })],
            sold: { units: 2, usedElsewhere: { i1: 1 } },
          }),
    );
    const view = render(ConsumptionConfirmDialog, {
      bookingId: 'b1',
      onclose: () => {},
      oncompleted: () => {},
      fetcher,
    });
    await view.findByText('Sold: 2');
    view.getByText('Already used for this sale: 1 unit');
    const qty = view.getByRole('spinbutton', { name: 'Filler' }) as HTMLInputElement;
    expect(qty.value).toBe('1');
    await fireEvent.input(qty, { target: { value: '2' } });
    await fireEvent.click(view.getByRole('button', { name: 'Complete & post stock' }));
    await waitFor(() => expect(fetcher.mock.calls.some(([, i]) => isPost(i))).toBe(true));
    const [, post] = fetcher.mock.calls.find(([, i]) => isPost(i))!;
    expect(JSON.parse(String(post!.body)).lines).toEqual([
      { itemId: 'i1', qty: 2, qtyConsumption: 2 },
    ]);
  });
});
