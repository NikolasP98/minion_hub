import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockDb } from '$server/test-utils/mock-db';
const auth = vi.hoisted(() => ({ authorize: vi.fn(), actor: vi.fn(), submit: vi.fn() }));
vi.mock('../../_shared/action-auth', () => ({
  requireAssistantCapability: auth.authorize,
  agentActor: auth.actor,
}));
vi.mock('$server/services/pos.service', async (original) => ({
  ...(await original<typeof import('$server/services/pos.service')>()),
  submitTicket: auth.submit,
}));
vi.mock('@sentry/sveltekit', () => ({ captureException: vi.fn() }));
import { PosError } from '$server/services/pos.service';
import { POST } from './+server';

beforeEach(() => {
  vi.clearAllMocks();
});
const sale = (extra = {}) => ({
  lines: [{ kind: 'service', description: 'Synthetic preview', qty: 1, unitPrice: 1.005 }],
  payments: [{ method: 'cash', amount: 1.01, tendered: 2 }],
  ...extra,
});
function request(body: unknown) {
  const url = new URL('http://localhost/api/gateway/actions/pos-sale');
  return {
    locals: {},
    url,
    request: new Request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  } as Parameters<typeof POST>[0];
}

describe('assistant POS money preview', () => {
  it('runs actual shared sale math and reads only settings and open-shift identity without a write', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([[], [{ id: 'open-shift' }]]);
    auth.authorize.mockResolvedValue({
      ctx: { db, tenantId: 'org-fixture' },
      principalId: 'fixture',
      capabilities: { can: () => false },
    });
    const response = await POST(request(sale()));
    expect(await response.json()).toMatchObject({
      preview: {
        subtotal: 1.01,
        total: 1.01,
        openShift: true,
        lines: [{ total: 1.01 }],
        paymentPolicyRevision: expect.stringMatching(/^[0-9a-f]{64}$/),
      },
    });
    expect(db.select).toHaveBeenCalledTimes(2);
    expect(db.insert).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
    expect(auth.actor).not.toHaveBeenCalled();
  });
  it.each([
    [
      sale({
        lines: [
          { kind: 'service', description: 'Synthetic', qty: 1, unitPrice: 1.005, discount: 1.02 },
        ],
      }),
      'invalid_discount',
    ],
    [sale({ payments: [{ method: 'cash', amount: 1 }] }), 'payment_mismatch'],
    [sale({ payments: [{ method: 'cash', amount: 1.01, tendered: 1 }] }), 'invalid_tender'],
  ])('returns a mapped domain failure instead of an uncaught preview error', async (body, code) => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([[]]);
    auth.authorize.mockResolvedValue({
      ctx: { db, tenantId: 'org-fixture' },
      principalId: 'fixture',
      capabilities: { can: () => false },
    });
    const response = await POST(request(body));
    expect(await response.json()).toMatchObject({ ok: false, code });
    expect(db.insert).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
  });
  it('rejects an unsupported configured currency before opening or submitting a sale', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([[{ currency: 'JPY', methods: [] }]]);
    auth.authorize.mockResolvedValue({
      ctx: { db, tenantId: 'org-fixture' },
      principalId: 'fixture',
      capabilities: { can: () => false },
    });
    expect(await (await POST(request(sale()))).json()).toMatchObject({
      ok: false,
      code: 'unsupported_pos_currency',
    });
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('requires the exact preview policy revision before an assistant confirmation can write', async () => {
    const { db } = createMockDb();
    auth.authorize.mockResolvedValue({
      ctx: { db, tenantId: 'org-fixture' },
      principalId: 'fixture',
      capabilities: { can: () => false },
    });

    const response = await POST(request(sale({ confirm: true })));

    expect(await response.json()).toMatchObject({ ok: false, code: 'pos_settings_changed' });
    expect(db.select).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
    expect(auth.actor).not.toHaveBeenCalled();
  });
});

describe('assistant sale reply and the stock view permission', () => {
  const as = (stockView: boolean) =>
    auth.authorize.mockResolvedValue({
      ctx: { tenantId: 'org-fixture' },
      principalId: 'fixture',
      capabilities: {
        can: (module: string, action: string) =>
          stockView && `${module}.${action}` === 'stock.view',
      },
    });
  const sell = async () =>
    (await POST(request(sale({ confirm: true, paymentPolicyRevision: 'a'.repeat(64) })))).json();
  const items = [
    { itemId: 'i1', itemCode: 'SKU', itemName: 'Filler', requested: 2, available: 1, deducted: 1 },
  ];
  const stockWarning = {
    code: 'negative_stock',
    message: 'sold below available stock: Filler (SKU): sold 2, deducted 1, missing 1',
    entryId: 'e1',
    items,
  };
  const made = { ok: true, ticketId: 't1', humanId: 'POS-1' };

  it.each([
    ['short', stockWarning],
    ['fully covered', null],
  ])(
    'a sale that is %s is made either way; its stock result needs the permission',
    async (_, warning) => {
      auth.submit.mockResolvedValue({
        ticket: { id: 't1', humanId: 'POS-1' },
        stockWarning: warning,
      });
      as(false);
      expect(await sell()).toEqual({ ...made, stockVisible: false });
      as(true);
      expect(await sell()).toEqual({ ...made, stockWarning: warning });
      expect(auth.submit.mock.calls[0]).toEqual(auth.submit.mock.calls[1]);
    },
  );

  it('a sale refused for stock names the supply only with the permission', async () => {
    const message = 'insufficient stock: Filler (SKU): requested 2, available 1';
    auth.submit.mockRejectedValue(new PosError(message, 'insufficient_stock', items as never));
    as(false);
    expect(await sell()).toEqual({
      ok: false,
      error: 'insufficient stock',
      code: 'insufficient_stock',
      stockVisible: false,
    });
    as(true);
    expect(await sell()).toEqual({ ok: false, error: message, code: 'insufficient_stock' });
  });

  it('any other refusal reads the same with and without the permission', async () => {
    auth.submit.mockRejectedValue(new PosError('open a shift first', 'no_open_shift'));
    for (const stockView of [false, true]) {
      as(stockView);
      expect(await sell()).toEqual({
        ok: false,
        error: 'open a shift first',
        code: 'no_open_shift',
      });
    }
  });
});
