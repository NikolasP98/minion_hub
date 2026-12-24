import '$server/test-utils/stock-work-unit-boundary';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createMockDb } from '$server/test-utils/mock-db';
import { PgDialect } from 'drizzle-orm/pg-core';

// ── pos-emission.service mock (seedShadowSeries / triggerShadowEmission /
// listEmissionsForTicket) — updatePosSettings calls seedShadowSeries when
// emission mode turns 'shadow'; this file only needs to assert THAT it's
// called, not re-verify the SQL (pos-emission.service.test.ts owns that). ──
const seedShadowSeriesMock = vi.fn<(tx: unknown, orgId: string) => Promise<void>>();
vi.mock('./pos-emission.service', () => ({
  seedShadowSeries: (tx: unknown, orgId: string) => seedShadowSeriesMock(tx, orgId),
  triggerShadowEmission: vi.fn(),
  listEmissionsForTicket: vi.fn(async () => []),
}));

import {
  getPosSettings,
  updatePosSettings,
  normalizeMethods,
  emissionAllowedByMethods,
  DEFAULT_POS_SETTINGS,
  openShift,
  closeShift,
  shiftSummary,
  computeExpected,
  lockedOpenShiftInTx,
  recordShiftCashCount,
} from './pos.service';
import { paymentPolicyRevision } from './pos/credit-method-policy';

beforeEach(() => {
  vi.clearAllMocks();
  seedShadowSeriesMock.mockResolvedValue(undefined);
});

const ctx = (db: unknown) => ({ db: db as never, tenantId: 'org-1' });
const actor = { id: 'u1', name: 'Test User' };

/** Records every `.set()` payload (same helper as `scheduling-bookings-unschedule.test.ts`). */
function captureUpdates(db: unknown) {
  const sets: Record<string, unknown>[] = [];
  const target = db as Record<string, unknown>;
  const inner = target['update'] as (...a: unknown[]) => Record<string, unknown>;
  target['update'] = vi.fn((...args: unknown[]) => {
    const chain = inner(...args);
    return new Proxy(chain, {
      get(t, prop) {
        if (prop === 'set')
          return (v: Record<string, unknown>) => {
            sets.push(v);
            return (t['set'] as (x: unknown) => unknown)(v);
          };
        return t[prop as string];
      },
    });
  });
  return sets;
}

const AUTO = {
  shiftMode: 'auto' as const,
  methods: [
    { id: 'cash', takesTendered: true },
    { id: 'card', takesTendered: false },
  ],
};
describe('normalizeMethods', () => {
  it('upgrades a legacy string[] row — takesTendered guessed true only for cash', () => {
    expect(normalizeMethods(['cash', 'card'])).toEqual([
      {
        id: 'cash',
        label: 'Cash',
        enabled: true,
        takesTendered: true,
        drawsOnCredit: false,
        requiresCreditDecision: false,
      },
      {
        id: 'card',
        label: 'Card',
        enabled: true,
        takesTendered: false,
        drawsOnCredit: false,
        requiresCreditDecision: false,
      },
    ]);
  });

  it('normalizes an ordinary legacy object to an explicit external tender', () => {
    const methods = [
      {
        id: 'culqi',
        label: 'Culqi',
        enabled: true,
        takesTendered: false,
        surcharge: { type: 'percent' as const, amount: 2.56 },
      },
    ];
    expect(normalizeMethods(methods)).toEqual([
      {
        ...methods[0],
        drawsOnCredit: false,
        requiresCreditDecision: false,
      },
    ]);
  });

  it('keeps a legacy credit identifier unresolved until a manager makes an explicit decision', () => {
    expect(normalizeMethods(['credit'])).toEqual([
      expect.objectContaining({
        id: 'credit',
        drawsOnCredit: null,
        requiresCreditDecision: true,
      }),
    ]);
    expect(normalizeMethods([{ id: 'credit', label: 'Credit', enabled: false }])).toEqual([
      expect.objectContaining({
        id: 'credit',
        enabled: false,
        drawsOnCredit: null,
        requiresCreditDecision: true,
      }),
    ]);
  });

  it('non-array input yields an empty list', () => {
    expect(normalizeMethods(null)).toEqual([]);
    expect(normalizeMethods(undefined)).toEqual([]);
  });
});

describe('getPosSettings / updatePosSettings', () => {
  it('keeps unsupported legacy currency settings readable for correction', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([[{ ...DEFAULT_POS_SETTINGS, currency: 'JPY' }]]);
    expect(await getPosSettings(ctx(db))).toMatchObject({
      currency: 'JPY',
      currencyIssue: 'unsupported_pos_currency',
    });
  });

  it('normalizes supported currency and rejects unsupported writes before mutation', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([[{ ...DEFAULT_POS_SETTINGS, currency: ' pen ' }]]);
    expect(await getPosSettings(ctx(db))).toMatchObject({ currency: 'PEN', currencyIssue: null });
    resolveSequence([[]]);
    await expect(updatePosSettings(ctx(db), { currency: 'KWD' })).rejects.toMatchObject({
      code: 'unsupported_pos_currency',
    });
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('returns DEFAULT_POS_SETTINGS when no row exists', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([[]]);
    const settings = await getPosSettings(ctx(db));
    expect(settings).toMatchObject({ ...DEFAULT_POS_SETTINGS, currencyIssue: null });
    expect(settings.supportedCurrencies).toContain('PEN');
    expect(settings.supportedCurrencies).not.toContain('JPY');
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('rejects an empty methods array', async () => {
    const { db } = createMockDb();
    await expect(updatePosSettings(ctx(db), { methods: [] })).rejects.toMatchObject({
      code: 'invalid_methods',
    });
  });

  it.each([undefined, null])(
    'rejects a methods-present write without an explicit row array: %s',
    async (methods) => {
      const { db, resolveSequence } = createMockDb();
      resolveSequence([[]]);
      await expect(updatePosSettings(ctx(db), { methods } as never)).rejects.toMatchObject({
        code: 'invalid_methods',
      });
      expect(db.insert).not.toHaveBeenCalled();
      expect(db.update).not.toHaveBeenCalled();
    },
  );

  it('rejects an uppercase method id', async () => {
    const { db } = createMockDb();
    await expect(
      updatePosSettings(ctx(db), {
        methods: [
          { id: 'Cash', label: 'Cash', enabled: true, takesTendered: true, drawsOnCredit: false },
        ],
      }),
    ).rejects.toMatchObject({ code: 'invalid_methods' });
  });

  it('rejects when every method is disabled', async () => {
    const { db } = createMockDb();
    await expect(
      updatePosSettings(ctx(db), {
        methods: [
          { id: 'cash', label: 'Cash', enabled: false, takesTendered: true, drawsOnCredit: false },
        ],
      }),
    ).rejects.toMatchObject({ code: 'invalid_methods' });
  });

  it('rejects a duplicate method id', async () => {
    const { db } = createMockDb();
    await expect(
      updatePosSettings(ctx(db), {
        methods: [
          { id: 'cash', label: 'Cash', enabled: true, takesTendered: true, drawsOnCredit: false },
          {
            id: 'cash',
            label: 'Cash dup',
            enabled: true,
            takesTendered: false,
            drawsOnCredit: false,
          },
        ],
      }),
    ).rejects.toMatchObject({ code: 'duplicate_method_id' });
  });

  it('rejects a negative surcharge amount', async () => {
    const { db } = createMockDb();
    await expect(
      updatePosSettings(ctx(db), {
        methods: [
          {
            id: 'card',
            label: 'Card',
            enabled: true,
            takesTendered: false,
            drawsOnCredit: false,
            surcharge: { type: 'percent', amount: -1 },
          },
        ],
      }),
    ).rejects.toMatchObject({ code: 'invalid_surcharge' });
  });

  it("rejects emission mode 'prod' — that value does not exist yet", async () => {
    const { db } = createMockDb();
    await expect(
      updatePosSettings(ctx(db), {
        emission: { mode: 'prod' as never, docTypeDefault: '03' },
      }),
    ).rejects.toMatchObject({ code: 'invalid_emission_mode' });
  });

  it('rejects an unrecognised emission docTypeDefault', async () => {
    const { db } = createMockDb();
    await expect(
      updatePosSettings(ctx(db), {
        emission: { mode: 'off', docTypeDefault: '99' as never },
      }),
    ).rejects.toMatchObject({ code: 'invalid_emission_doctype' });
  });

  it('rejects an invalid requirements.identityDocument value', async () => {
    // Bypasses the API's zod enum (a hand-rolled caller, or a future non-zod
    // path) — mirrors the invalid_methods/invalid_emission_* tests above:
    // validateRequirements must reject before the DB write, not after.
    const { db } = createMockDb();
    await expect(
      updatePosSettings(ctx(db), {
        requirements: { identityDocument: 'mandatory' as never },
      }),
    ).rejects.toMatchObject({ code: 'invalid_requirements' });
  });

  it('saves requirements.identityDocument = "required" (D2 repro: PUT /api/pos/settings 500)', async () => {
    const { db, resolveSequence } = createMockDb();
    const savedRow = {
      orgId: 'org-1',
      methods: DEFAULT_POS_SETTINGS.methods,
      currency: 'PEN',
      requireCustomer: false,
      allowPriceOverride: true,
      emission: { mode: 'off', docTypeDefault: '03' },
      requirements: { identityDocument: 'required' },
    };
    resolveSequence([[], [savedRow]]); // getPosSettings (no row) -> upsert returning
    const result = await updatePosSettings(ctx(db), {
      requirements: { identityDocument: 'required' },
    });
    expect(result.requirements).toEqual({ identityDocument: 'required', phone: 'off' });
  });

  it('enabling shadow mode seeds the beta series inside the same transaction', async () => {
    const { db, resolveSequence } = createMockDb();
    const savedRow = {
      orgId: 'org-1',
      methods: DEFAULT_POS_SETTINGS.methods,
      currency: 'PEN',
      requireCustomer: false,
      allowPriceOverride: true,
      emission: { mode: 'shadow', docTypeDefault: '03' },
    };
    resolveSequence([[], [savedRow]]); // getPosSettings (no row) -> upsert returning
    const result = await updatePosSettings(ctx(db), {
      emission: { mode: 'shadow', docTypeDefault: '03' },
    });
    expect(result.emission).toEqual({ mode: 'shadow', docTypeDefault: '03' });
    expect(seedShadowSeriesMock).toHaveBeenCalledTimes(1);
    expect(seedShadowSeriesMock).toHaveBeenCalledWith(expect.anything(), 'org-1');
  });

  it('leaving emission off never seeds the beta series', async () => {
    const { db, resolveSequence } = createMockDb();
    const savedRow = {
      orgId: 'org-1',
      methods: DEFAULT_POS_SETTINGS.methods,
      currency: 'PEN',
      requireCustomer: true,
      allowPriceOverride: true,
      emission: { mode: 'off', docTypeDefault: '03' },
    };
    resolveSequence([[], [savedRow]]);
    await updatePosSettings(ctx(db), { requireCustomer: true });
    expect(seedShadowSeriesMock).not.toHaveBeenCalled();
  });

  it('defaults emission to mode:off when no row exists', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([[]]);
    expect((await getPosSettings(ctx(db))).emission).toEqual({
      mode: 'off',
      docTypeDefault: '03',
    });
  });

  it('hands out a defensive copy — mutating the result never corrupts the defaults', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([[], []]); // two no-row reads
    const first = await getPosSettings(ctx(db));
    first.methods.push({
      id: 'hacked',
      label: 'Hacked',
      enabled: true,
      takesTendered: false,
      drawsOnCredit: false,
      requiresCreditDecision: false,
    });
    first.methods[0] = {
      id: 'stolen',
      label: 'Stolen',
      enabled: true,
      takesTendered: false,
      drawsOnCredit: false,
      requiresCreditDecision: false,
    };
    const second = await getPosSettings(ctx(db));
    expect(second.methods.map((m) => m.id)).toEqual(['cash', 'card', 'yape', 'plin', 'transfer']);
    expect(DEFAULT_POS_SETTINGS.methods.map((m) => m.id)).toEqual([
      'cash',
      'card',
      'yape',
      'plin',
      'transfer',
    ]);
    // the singleton itself is frozen — direct mutation throws
    expect(() =>
      DEFAULT_POS_SETTINGS.methods.push({
        id: 'nope',
        label: 'Nope',
        enabled: true,
        takesTendered: false,
        drawsOnCredit: false,
        requiresCreditDecision: false,
      }),
    ).toThrow();
  });

  it('uses a deterministic revision that distinguishes ambiguous legacy credit from explicit false', () => {
    const base = {
      ...DEFAULT_POS_SETTINGS,
      methods: normalizeMethods(['credit']),
    };
    const ambiguous = paymentPolicyRevision(base);
    expect(ambiguous).toMatch(/^[0-9a-f]{64}$/);
    expect(paymentPolicyRevision(base)).toBe(ambiguous);
    expect(
      paymentPolicyRevision({
        ...base,
        methods: [
          {
            ...base.methods[0],
            drawsOnCredit: false,
            requiresCreditDecision: false,
          },
        ],
      }),
    ).not.toBe(ambiguous);
    expect(
      paymentPolicyRevision({
        ...DEFAULT_POS_SETTINGS,
        methods: [...DEFAULT_POS_SETTINGS.methods].reverse(),
      }),
    ).not.toBe(paymentPolicyRevision(DEFAULT_POS_SETTINGS));
  });
});

describe('computeExpected', () => {
  const methods = DEFAULT_POS_SETTINGS.methods; // cash is the only takesTendered method

  it('folds the cash float into cash only', () => {
    expect(computeExpected({ cash: 35.5, card: 30 }, { cash: 50 }, methods)).toEqual({
      cash: 85.5,
      card: 30,
    });
  });
  it('cash float with zero cash payments still yields expected.cash = float', () => {
    expect(computeExpected({ card: 30 }, { cash: 50 }, methods)).toEqual({ cash: 50, card: 30 });
  });
  it('missing float key → expected.cash is just the payment sum', () => {
    expect(computeExpected({ cash: 12.34 }, {}, methods)).toEqual({ cash: 12.34 });
  });
  it('non-cash float keys are NOT folded into their methods', () => {
    expect(computeExpected({ card: 30 }, { card: 100 }, methods)).toEqual({ cash: 0, card: 30 });
  });
  it('a takesTendered method other than cash also gets its float folded in', () => {
    const custom = [{ id: 'till2', label: 'Till 2', enabled: true, takesTendered: true }];
    expect(computeExpected({ till2: 10 }, { till2: 5 }, custom)).toEqual({ till2: 15 });
  });
  it('a non-takesTendered method never gets a float folded in', () => {
    const custom = [{ id: 'card', label: 'Card', enabled: true, takesTendered: false }];
    expect(computeExpected({ card: 10 }, { card: 999 }, custom)).toEqual({ card: 10 });
  });
});

describe('openShift', () => {
  it('opens a shift when none is open', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([
      [], // settings: default scale-2 currency
      [], // pre-check: no open shift
      [{ id: 's1', orgId: 'org-1', status: 'open', openedBy: 'u1', openingFloat: { cash: 100 } }], // insert returning
    ]);
    const shift = await openShift(ctx(db), { openingFloat: { cash: 100 }, actor });
    expect(shift.id).toBe('s1');
    expect(db.insert).toHaveBeenCalled();
  });

  it('throws shift_already_open when the SAME user already has one open', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([[], [{ id: 's0', status: 'open' }]]);
    await expect(openShift(ctx(db), { openingFloat: {}, actor })).rejects.toMatchObject({
      code: 'shift_already_open',
    });
    expect(db.insert).not.toHaveBeenCalled();
  });

  // Shifts are per user (migration 20261011000000): the pre-check is scoped to
  // the actor, so a colleague's open register no longer blocks this one. The
  // mock db cannot assert the WHERE itself — what it pins is that an empty
  // per-user pre-check still inserts; the hard guarantee is the partial unique
  // index `pos_shifts_one_open_per_user`.
  it('opens one for a second user while a colleague is open', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([
      [], // settings
      [], // per-user pre-check: nothing open for THIS actor
      [{ id: 's2', orgId: 'org-1', status: 'open', openedBy: 'u2', openingFloat: {} }],
    ]);
    const shift = await openShift(ctx(db), {
      openingFloat: {},
      actor: { id: 'u2', name: 'Second' },
    });
    expect(shift.openedBy).toBe('u2');
  });
});

describe('closeShift', () => {
  it('throws no_open_shift when there is nothing to close', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([[], []]); // settings (defaults), load open shift → none
    await expect(closeShift(ctx(db), { counted: {}, actor })).rejects.toMatchObject({
      code: 'no_open_shift',
    });
  });

  it('computes expected = float.cash + Σ every payment row (a same-shift cash refund nets to 0), persists counted verbatim', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([
      [], // settings lookup (defaults — cash is the only takesTendered method)
      [{ id: 's1', orgId: 'org-1', status: 'open', openingFloat: { cash: 50 } }], // load open shift
      [
        { method: 'cash', amount: '25.50' },
        { method: 'cash', amount: '10.00' },
        { method: 'card', amount: '30.00' },
        { method: 'cash', amount: '99.00' }, // a ticket voided in this same shift…
        { method: 'cash', amount: '-99.00' }, // …and its cash refund row (voidTicket)
      ], // every payment row of the shift (rows pre-group for the mock)
      [
        {
          id: 's1',
          orgId: 'org-1',
          status: 'closed',
          openingFloat: { cash: 50 },
          expected: { cash: 85.5, card: 30 },
          counted: { cash: 84, card: 30 },
        },
      ], // update returning
    ]);
    const closed = await closeShift(ctx(db), {
      counted: { cash: 84, card: 30 },
      note: 'short',
      actor,
    });
    expect(closed.expected).toEqual({ cash: 85.5, card: 30 });
    expect(closed.counted).toEqual({ cash: 84, card: 30 });
  });

  it('closes with a NEGATIVE expected cash when a cross-shift cash refund exceeds the shift sales (no 500)', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([
      [], // settings lookup (defaults — cash is the only takesTendered method)
      [{ id: 's2', orgId: 'org-1', status: 'open', openingFloat: { cash: 20 } }], // load open shift
      [
        { method: 'cash', amount: '-99.00' }, // refund row for a ticket sold in an EARLIER shift
      ],
      [
        {
          id: 's2',
          orgId: 'org-1',
          status: 'closed',
          openingFloat: { cash: 20 },
          expected: { cash: -79 },
          counted: { cash: 0 },
        },
      ], // update returning
    ]);
    const closed = await closeShift(ctx(db), { counted: { cash: 0 }, actor });
    expect(closed.expected).toEqual({ cash: -79 });
  });

  it('records a method the till does not count at the server total, ignoring the client value', async () => {
    const { db, resolveSequence } = createMockDb();
    const sets = captureUpdates(db);
    resolveSequence([
      [], // settings (defaults: cash counted; card, yape, plin, transfer recorded)
      [{ id: 's1', orgId: 'org-1', status: 'open', openingFloat: { cash: 50 } }],
      [
        { method: 'cash', amount: '10.00' },
        { method: 'card', amount: '30.00' },
      ],
      [{ id: 's1', orgId: 'org-1', status: 'closed', openingFloat: {}, expected: {}, counted: {} }],
    ]);
    await closeShift(ctx(db), { counted: { cash: 58, card: 999, yape: 5 }, actor });
    expect(sets[0].counted).toEqual({ cash: 58, card: 30, yape: 0, plin: 0, transfer: 0 });
  });

  it('throws no_open_shift when the shift closed while this close waited for it', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([
      [], // settings
      [{ id: 's1', orgId: 'org-1', status: 'open', openingFloat: {} }],
      [], // payments
      [], // conditional update: the row is no longer open
    ]);
    await expect(closeShift(ctx(db), { counted: {}, actor })).rejects.toMatchObject({
      code: 'no_open_shift',
    });
  });

  it('closes the shift named by shiftId (a manager counting someone else)', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([
      [], // settings
      [{ id: 's9', orgId: 'org-1', status: 'open', openedBy: 'u2', openingFloat: {} }], // load by id
      [], // payments
      [{ id: 's9', orgId: 'org-1', status: 'closed', openingFloat: {}, expected: {}, counted: {} }],
    ]);
    const closed = await closeShift(ctx(db), { counted: {}, actor, shiftId: 's9' });
    expect(closed.id).toBe('s9');
  });
});

describe('shiftSummary', () => {
  it('aggregates byMethod/gross/ticketCount/voidCount — void tickets excluded from gross, counted in ticketCount+voidCount', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([
      [], // settings: default scale-2 currency
      [
        { method: 'cash', amount: '20.00' },
        { method: 'card', amount: '15.00' },
      ], // every payment row of the shift, grouped by method
      [
        { status: 'submitted', total: '20.00' },
        { status: 'submitted', total: '15.00' },
        { status: 'void', total: '99.00' },
      ], // all tickets for this shift (2 submitted + 1 void)
    ]);
    const summary = await shiftSummary(ctx(db), 's1');
    expect(summary.byMethod).toEqual({ cash: 20, card: 15 });
    expect(summary.gross).toBe(35);
    expect(summary.ticketCount).toBe(3);
    expect(summary.voidCount).toBe(1);
  });

  it('a cash refund for a ticket sold in an EARLIER shift shows as −X here; a credit refund never touches byMethod', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([
      [], // settings
      [
        { method: 'cash', amount: '20.00' },
        { method: 'cash', amount: '-99.00' }, // refund row written by voidTicket into THIS shift
      ],
      [{ status: 'submitted', total: '20.00' }], // the voided ticket belongs to the earlier shift
    ]);
    const summary = await shiftSummary(ctx(db), 's2');
    expect(summary.byMethod).toEqual({ cash: -79 });
    expect(summary.gross).toBe(20);
  });

  it('"unemitted" counts only what the close will send: non-zero, no undeclared tender (S2)', async () => {
    const { db, resolveSequence } = createMockDb();
    const queries: string[] = [];
    const params: unknown[][] = [];
    (db as unknown as { execute: unknown }).execute = vi.fn(async (q: unknown) => {
      const rendered = new PgDialect().sqlToQuery(q as Parameters<PgDialect['sqlToQuery']>[0]);
      queries.push(rendered.sql);
      params.push(rendered.params);
      return rendered.sql.includes('pos_tickets t') ? [{ n: 2 }] : undefined;
    });
    resolveSequence([
      [
        {
          orgId: 'org-1',
          currency: 'PEN',
          emission: { mode: 'shadow', docTypeDefault: '03' },
          methods: [
            { id: 'cash', label: 'Efectivo', enabled: true, takesTendered: true, sunat: false },
            { id: 'card', label: 'Tarjeta', enabled: true, takesTendered: false },
          ],
        },
      ],
      [],
      [],
    ]);
    const summary = await shiftSummary(ctx(db), 's1');
    const count = queries.findIndex((q) => q.includes('pos_tickets t'));
    expect(summary.unemitted).toBe(2);
    expect(queries[count]).toContain('t.total > 0');
    expect(queries[count]).toContain('p.method in');
    expect(params[count]).toContain('cash');
  });
});

describe('emissionAllowedByMethods', () => {
  const methods = [
    { id: 'cash', label: 'Efectivo', enabled: true, takesTendered: true, sunat: false },
    { id: 'plin', label: 'PLIN-FACES', enabled: true, takesTendered: false },
    { id: 'plin-sebas', label: 'PLIN-SEBAS', enabled: true, takesTendered: false, sunat: false },
  ];
  it('admits a ticket paid only with SUNAT methods (absent flag = admissible)', () => {
    expect(emissionAllowedByMethods(methods, [{ method: 'plin' }])).toBe(true);
  });
  it('keeps out cash and the -SEBAS methods, even on a split payment', () => {
    expect(emissionAllowedByMethods(methods, [{ method: 'cash' }])).toBe(false);
    expect(emissionAllowedByMethods(methods, [{ method: 'plin-sebas' }])).toBe(false);
    expect(emissionAllowedByMethods(methods, [{ method: 'plin' }, { method: 'cash' }])).toBe(false);
  });
  it('treats a method no longer in settings as admissible', () => {
    expect(emissionAllowedByMethods(methods, [{ method: 'card' }])).toBe(true);
  });
});

describe('Caja automática (spec 148)', () => {
  it('defaults to manual and saves auto', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([[]]);
    expect((await getPosSettings(ctx(db))).shiftMode).toBe('manual');

    const second = createMockDb();
    second.resolveSequence([[], [{ orgId: 'org-1', currency: 'PEN', shiftMode: 'auto' }]]);
    const saved = await updatePosSettings(ctx(second.db), { shiftMode: 'auto' });
    expect(saved.shiftMode).toBe('auto');
  });

  it('rejects an unknown shift mode before writing', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([[]]);
    await expect(
      updatePosSettings(ctx(db), { shiftMode: 'nightly' as never }),
    ).rejects.toMatchObject({ code: 'invalid_shift_mode' });
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('auto mode opens the missing shift in the caller transaction; manual mode does not', async () => {
    const auto = createMockDb();
    // plain read (none) → FOR SHARE (none) → insert → FOR SHARE (the new row)
    auto.resolveSequence([[], [], [], [{ id: 's-new', orgId: 'org-1', status: 'open' }]]);
    const opened = await lockedOpenShiftInTx(auto.db as never, 'org-1', 'u1', AUTO);
    expect(opened?.id).toBe('s-new');
    expect(auto.db.insert).toHaveBeenCalledTimes(1);

    const manual = createMockDb();
    manual.resolveSequence([[]]);
    expect(
      await lockedOpenShiftInTx(manual.db as never, 'org-1', 'u1', {
        ...AUTO,
        shiftMode: 'manual',
      }),
    ).toBeUndefined();
    expect(manual.db.insert).not.toHaveBeenCalled();
  });

  it("auto mode: the first sale after local midnight closes yesterday's shift and opens today's (S2)", async () => {
    const { db, resolveSequence } = createMockDb();
    const sets = captureUpdates(db);
    const yesterday = new Date(Date.now() - 36 * 60 * 60 * 1000);
    resolveSequence([
      [{ openedAt: yesterday }], // plain read: an open shift from before midnight
      [{ tz: 'America/Lima' }], // fin settings timezone
      [
        {
          id: 's-old',
          orgId: 'org-1',
          status: 'open',
          openedBy: 'u1',
          openedAt: yesterday,
          openingFloat: {},
        },
      ], // FOR UPDATE: still stale
      [{ method: 'cash', amount: '20.00' }], // its payments: it took cash
      [{ id: 's-old', status: 'closed' }], // close update returning
      [], // FOR SHARE: no open shift any more
      [], // insert today's
      [{ id: 's-today', orgId: 'org-1', status: 'open' }], // FOR SHARE: today's
    ]);
    const open = await lockedOpenShiftInTx(db as never, 'org-1', 'u1', AUTO);
    expect(open?.id).toBe('s-today');
    expect(sets[0]).toMatchObject({
      status: 'closed',
      closedBy: 'u1',
      note: 'Cierre automático',
      counted: { cash: 20 },
      cashCountDue: true,
    });
    expect(db.insert).toHaveBeenCalledTimes(1);
  });

  it('auto mode: a shift opened today is reused as is', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([
      [{ openedAt: new Date() }],
      [{ tz: 'America/Lima' }],
      [{ id: 's-today', orgId: 'org-1', status: 'open' }],
    ]);
    expect((await lockedOpenShiftInTx(db as never, 'org-1', 'u1', AUTO))?.id).toBe('s-today');
    expect(db.update).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('an automatic close counts every method at the register total, cash included', async () => {
    const { db, resolveSequence } = createMockDb();
    const sets = captureUpdates(db);
    resolveSequence([
      [],
      [{ id: 's1', orgId: 'org-1', status: 'open', openingFloat: { cash: 50 } }],
      [
        { method: 'cash', amount: '10.00' },
        { method: 'card', amount: '30.00' },
      ],
      [{ id: 's1', orgId: 'org-1', status: 'closed', openingFloat: {}, expected: {}, counted: {} }],
    ]);
    await closeShift(ctx(db), { counted: {}, countedFromExpected: true, shiftId: 's1', actor });
    expect(sets[0].counted).toEqual({ cash: 60, card: 30, yape: 0, plin: 0, transfer: 0 });
    // It took cash and nobody counted: a manager owes the real count (S2).
    expect(sets[0].cashCountDue).toBe(true);
  });

  it('records an owed cash count: drawer methods only, settles the flag (S2)', async () => {
    const { db, resolveSequence } = createMockDb();
    const sets = captureUpdates(db);
    resolveSequence([
      [], // settings (defaults: cash is the drawer method)
      [
        {
          id: 's1',
          orgId: 'org-1',
          status: 'closed',
          cashCountDue: true,
          counted: { cash: 120, card: 300 },
        },
      ],
      [
        {
          id: 's1',
          orgId: 'org-1',
          status: 'closed',
          openingFloat: {},
          expected: {},
          counted: { cash: 100, card: 300 },
        },
      ],
    ]);
    await recordShiftCashCount(ctx(db), 's1', { counted: { cash: 100, card: 1 }, actor });
    expect(sets[0]).toMatchObject({ counted: { cash: 100, card: 300 }, cashCountDue: false });
  });

  it('refuses a count nobody owes', async () => {
    const { db, resolveSequence } = createMockDb();
    resolveSequence([[], []]);
    await expect(
      recordShiftCashCount(ctx(db), 's1', { counted: { cash: 1 }, actor }),
    ).rejects.toMatchObject({ code: 'not_found' });
  });

  it("auto mode: a row another sale already rolled over is used as today's, not closed again (S2)", async () => {
    const { db, resolveSequence } = createMockDb();
    const yesterday = new Date(Date.now() - 36 * 60 * 60 * 1000);
    resolveSequence([
      [{ openedAt: yesterday }], // plain read saw yesterday's shift…
      [{ tz: 'America/Lima' }],
      [{ id: 's-today', orgId: 'org-1', status: 'open', openedBy: 'u1', openedAt: new Date() }], // …the lock finds today's
      [{ id: 's-today', orgId: 'org-1', status: 'open' }], // FOR SHARE
    ]);
    expect((await lockedOpenShiftInTx(db as never, 'org-1', 'u1', AUTO))?.id).toBe('s-today');
    expect(db.update).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('a close without any cash payment needs no count: cash counted = expected, nothing owed (S2)', async () => {
    const { db, resolveSequence } = createMockDb();
    const sets = captureUpdates(db);
    resolveSequence([
      [],
      [{ id: 's1', orgId: 'org-1', status: 'open', openingFloat: { cash: 50 } }],
      [{ method: 'card', amount: '30.00' }],
      [{ id: 's1', orgId: 'org-1', status: 'closed', openingFloat: {}, expected: {}, counted: {} }],
    ]);
    await closeShift(ctx(db), { counted: {}, actor });
    expect(sets[0].counted).toMatchObject({ cash: 50, card: 30 });
    expect(sets[0].cashCountDue).toBe(false);
  });
});
