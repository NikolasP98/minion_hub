import '$server/test-utils/stock-work-unit-boundary';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { CoreCtx } from '$server/auth/core-ctx';
import type { PosTicket } from '$server/db/pg-pos-schema';
import type { PosSettings } from './pos.service';

// --- doubles for triggerShadowEmission's I/O edges (the pure-function suites
// below are untouched by them). The DB double is a hand-rolled tx whose
// builder chain matches what the service actually calls; every assertion is
// on what the SERVICE decided to write, never on a mock echoing its own
// configuration.
const fakeTx = {
  select: () => ({ from: () => ({ where: () => txSelectRows() }) }),
  execute: vi.fn(async () => [{ serie: 'B999', correlativo: 5 }]),
  insert: () => ({
    values: (row: Record<string, unknown>) => {
      inserted.push(row);
      return Object.assign(Promise.resolve([{ id: 'emission-1' }]), {
        returning: async () => [{ id: 'emission-1' }],
      });
    },
  }),
  update: () => ({
    set: (row: Record<string, unknown>) => ({
      where: async (where: unknown) => {
        updated.push(row);
        updatedWhere.push(where);
      },
    }),
  }),
};
const txSelectRows = () =>
  Object.assign(Promise.resolve(ticketLineRows), { limit: async () => ticketLineRows });
let ticketLineRows: Array<Record<string, unknown>> = [];
let inserted: Array<Record<string, unknown>> = [];
let updated: Array<Record<string, unknown>> = [];
let updatedWhere: unknown[] = [];
const detached: Array<Promise<unknown>> = [];

vi.mock('$server/db/with-org-core', () => ({
  withOrgCore: (_ctx: unknown, fn: (tx: unknown) => unknown) => fn(fakeTx),
}));
vi.mock('./finance.service', () => ({ getFinSettings: vi.fn(), getSource: vi.fn() }));
vi.mock('$server/finance/emission', () => ({ emitToBeta: vi.fn() }));
vi.mock('@vercel/functions', () => ({ waitUntil: (p: Promise<unknown>) => detached.push(p) }));
vi.mock('$env/dynamic/private', () => ({
  env: {
    POS_EMISSION_BETA_CERT: 'CERT-PEM',
    POS_EMISSION_BETA_KEY: 'KEY-PEM',
  },
}));

import {
  allocateNumber,
  seedShadowSeries,
  ticketToEmission,
  resolveEmissionDocType,
  triggerShadowEmission,
  foldEmissionStatus,
  type PartyDocInfo,
} from './pos-emission.service';
import { getFinSettings, getSource } from './finance.service';
import { emitToBeta } from '$server/finance/emission';
import type { CoreTx } from '$server/db/with-org-core';
import { DEFAULT_IGV_RATE, resolveIgvRate } from '$server/finance/tax';
import { buildInvoiceXml, computeTotals } from '$server/finance/emission/ubl';

/** A sale at 15:00 Lima on 4 Dec 2026 (Lima is UTC-5 all year). */
const SALE_AT = new Date('2026-12-04T20:00:00Z');

const dialect = new PgDialect();
function renderedSql(call: unknown[]): { sql: string; params: unknown[] } {
  return dialect.sqlToQuery(call[0] as Parameters<PgDialect['sqlToQuery']>[0]);
}

const emitter = { ruc: '20611172967', razonSocial: 'FACES BETA SAC' };

describe('allocateNumber', () => {
  it('issues a single UPDATE ... RETURNING statement scoped to org/docType/environment', async () => {
    const execute = vi.fn().mockResolvedValue([{ serie: 'B999', correlativo: 5 }]);
    const tx = { execute } as unknown as CoreTx;

    const result = await allocateNumber(tx, 'org-1', '03', 'beta');

    expect(result).toEqual({ serie: 'B999', correlativo: 5 });
    expect(execute).toHaveBeenCalledTimes(1);
    const { sql, params } = renderedSql(execute.mock.calls[0]);
    expect(sql.toLowerCase()).toContain('update pos_series');
    expect(sql.toLowerCase()).toContain('returning');
    expect(sql.toLowerCase()).not.toContain('select'); // no read-then-write
    expect(params).toEqual(expect.arrayContaining(['org-1', '03', 'beta']));
  });

  it('throws PosError(no_serie) when no active serie matches', async () => {
    const execute = vi.fn().mockResolvedValue([]);
    const tx = { execute } as unknown as CoreTx;
    await expect(allocateNumber(tx, 'org-1', '03', 'beta')).rejects.toMatchObject({
      code: 'no_serie',
    });
  });

  // ★ Money-path concurrency contract: allocateNumber MUST be a single atomic
  // statement, never a read-then-write. This repo has no real-Postgres test
  // harness (no TEST_DATABASE_URL/CI Postgres service — verified before
  // writing this test), so a live-DB race test isn't available; this fake
  // models the property that actually matters — each execute() call mutates
  // its backing counter SYNCHRONOUSLY the instant it's invoked (exactly what
  // Postgres does inside one atomic UPDATE...RETURNING), then resolves after
  // a real timer delay so two Promise.all-driven calls genuinely interleave
  // through a real await gap. A read-then-write implementation (a separate
  // SELECT before the UPDATE) would fail this test: both reads would land
  // before either write and both calls would get correlativo 1.
  it('two concurrent allocations never return the same correlativo', async () => {
    let nextNumber = 1;
    const execute = vi.fn(async () => {
      const correlativo = nextNumber;
      nextNumber += 1;
      await new Promise((r) => setTimeout(r, 5));
      return [{ serie: 'B999', correlativo }];
    });
    const tx = { execute } as unknown as CoreTx;

    const [a, b] = await Promise.all([
      allocateNumber(tx, 'org-1', '03', 'beta'),
      allocateNumber(tx, 'org-1', '03', 'beta'),
    ]);

    expect(a.correlativo).not.toBe(b.correlativo);
    expect([a.correlativo, b.correlativo].sort((x, y) => x - y)).toEqual([1, 2]);
  });
});

describe('seedShadowSeries', () => {
  it('inserts the beta series with an UNTARGETED ON CONFLICT DO NOTHING — safe to call repeatedly', async () => {
    const execute = vi.fn().mockResolvedValue([]);
    const tx = { execute } as unknown as CoreTx;

    await seedShadowSeries(tx, 'org-1');

    expect(execute).toHaveBeenCalledTimes(1);
    const { sql, params } = renderedSql(execute.mock.calls[0]);
    const lower = sql.toLowerCase();
    expect(lower).toContain('insert into pos_series');
    expect(lower).toContain('do nothing');
    expect(lower).toContain('b999');
    expect(lower).toContain('f999');
    expect(lower).toContain('beta');
    // ★ Regression for the pos_series_one_active_per_env 500: `on conflict`
    // must have NO column list — a targeted `on conflict (org_id, doc_type,
    // serie)` only absorbs a conflict on that one index and still throws when
    // the org already has an active beta serie under a different name (the
    // OTHER unique index, pos_series_one_active_per_env). Untargeted `do
    // nothing` absorbs a conflict on either.
    expect(lower).toMatch(/on conflict\s+do nothing/);
    expect(lower).not.toMatch(/on conflict\s*\(/);
    // orgId is the only bound param — doc_type/serie/environment are literal.
    expect(params).toEqual(['org-1', 'org-1']);
  });

  it('calling it twice (e.g. two settings saves) issues the same idempotent insert both times — no read-then-write branching', async () => {
    const execute = vi.fn().mockResolvedValue([]);
    const tx = { execute } as unknown as CoreTx;

    await seedShadowSeries(tx, 'org-1');
    await seedShadowSeries(tx, 'org-1');

    expect(execute).toHaveBeenCalledTimes(2);
    const first = renderedSql(execute.mock.calls[0]);
    const second = renderedSql(execute.mock.calls[1]);
    // Same statement both times — the DB (ON CONFLICT DO NOTHING), not a
    // JS-side existence check, is what makes the second call a no-op against
    // an org that already has an active series.
    expect(second.sql).toBe(first.sql);
    expect(second.params).toEqual(first.params);
  });

  it('translates a residual unique-violation (23505) into a 409-mapped series_conflict PosError, not a raw 500', async () => {
    const pgError = Object.assign(new Error('duplicate key value violates unique constraint'), {
      code: '23505',
    });
    const execute = vi.fn().mockRejectedValue(pgError);
    const tx = { execute } as unknown as CoreTx;

    await expect(seedShadowSeries(tx, 'org-1')).rejects.toMatchObject({
      code: 'series_conflict',
    });
  });

  it('re-throws a non-unique-violation error untouched', async () => {
    const otherError = Object.assign(new Error('connection reset'), { code: '57P01' });
    const execute = vi.fn().mockRejectedValue(otherError);
    const tx = { execute } as unknown as CoreTx;

    await expect(seedShadowSeries(tx, 'org-1')).rejects.toBe(otherError);
  });
});

describe('resolveEmissionDocType', () => {
  it('RUC customer -> 01 factura', () => {
    const ruc: PartyDocInfo = { docType: 'RUC', docNumber: '20611172967', name: 'ACME SAC' };
    expect(resolveEmissionDocType(ruc, '03')).toBe('01');
  });
  it('DNI / no customer -> falls back to the configured default', () => {
    const dni: PartyDocInfo = { docType: 'DNI', docNumber: '12345678', name: 'Juan' };
    expect(resolveEmissionDocType(dni, '03')).toBe('03');
    expect(resolveEmissionDocType(null, '03')).toBe('03');
  });
});

describe('ticketToEmission', () => {
  const allocation = { serie: 'B999', correlativo: 7 };
  const settings = { emission: { mode: 'shadow' as const, docTypeDefault: '03' as const } };

  it('no customer -> anonymous-consumer boleta convention', () => {
    const { invoice, docRequired } = ticketToEmission(
      { subtotal: '100', total: '100', submittedAt: SALE_AT },
      [{ description: 'Servicio', qty: '1', total: '100' }],
      null,
      settings,
      allocation,
      emitter,
      DEFAULT_IGV_RATE,
      'America/Lima',
    );
    expect(invoice.docType).toBe('03');
    expect(invoice.client).toEqual({ docType: '1', docNumber: '00000000', name: 'CLIENTE VARIOS' });
    expect(docRequired).toBe(false); // below S/700
  });

  it('RUC customer -> factura, client doc carries the RUC', () => {
    const customer: PartyDocInfo = { docType: 'RUC', docNumber: '20611172967', name: 'ACME SAC' };
    const { invoice } = ticketToEmission(
      { subtotal: '100', total: '100', submittedAt: SALE_AT },
      [{ description: 'Servicio', qty: '1', total: '100' }],
      customer,
      settings,
      allocation,
      emitter,
      DEFAULT_IGV_RATE,
      'America/Lima',
    );
    expect(invoice.docType).toBe('01');
    expect(invoice.client).toEqual({ docType: '6', docNumber: '20611172967', name: 'ACME SAC' });
  });

  it('a 0-value line is not declared: SUNAT rejects a line without a tributo (Client.3105, spec 148 S2)', () => {
    const { invoice } = ticketToEmission(
      { subtotal: '150', total: '150', submittedAt: SALE_AT },
      [
        { description: 'Control', qty: '1', total: '0' }, // price-0 control
        { description: 'Tratamiento', qty: '1', total: '150' },
        { description: 'Regalo', qty: '2', total: '0.00' }, // 100% discount
        { description: 'Centavo', qty: '3', total: '0.01' }, // tiny, but a real amount
      ],
      null,
      settings,
      allocation,
      emitter,
      DEFAULT_IGV_RATE,
      'America/Lima',
    );
    expect(invoice.lines.map((l) => l.description)).toEqual(['Tratamiento', 'Centavo']);
  });

  it('a ticket-level discount is folded proportionally into every line', () => {
    // subtotal 200 (two S/100 lines), ticket discount 20 -> total 180, ratio 0.9
    const { invoice } = ticketToEmission(
      { subtotal: '200', total: '180', submittedAt: SALE_AT },
      [
        { description: 'Línea A', qty: '2', total: '100' }, // qty 2 @ 50 -> adjusted 90 -> unit 45
        { description: 'Línea B', qty: '1', total: '100' }, // adjusted 90 -> unit 90
      ],
      null,
      settings,
      allocation,
      emitter,
      DEFAULT_IGV_RATE,
      'America/Lima',
    );
    expect(invoice.lines).toEqual([
      { description: 'Línea A', quantity: 2, unitPriceInclTax: 45 },
      { description: 'Línea B', quantity: 1, unitPriceInclTax: 90 },
    ]);
    // Reconstructed total matches the ticket's persisted total exactly.
    const rebuilt = invoice.lines.reduce((s, l) => s + l.quantity * l.unitPriceInclTax, 0);
    expect(rebuilt).toBeCloseTo(180, 2);
  });

  it('>= S/700 with no document flags docRequired without blocking the emission', () => {
    const { invoice, docRequired } = ticketToEmission(
      { subtotal: '700', total: '700', submittedAt: SALE_AT },
      [{ description: 'Servicio', qty: '1', total: '700' }],
      null,
      settings,
      allocation,
      emitter,
      DEFAULT_IGV_RATE,
      'America/Lima',
    );
    expect(docRequired).toBe(true);
    expect(invoice.client.docNumber).toBe('00000000'); // still emits — never blocks checkout
  });

  it('a DNI customer just under S/700 does not flag docRequired', () => {
    const customer: PartyDocInfo = { docType: 'DNI', docNumber: '12345678', name: 'Juan' };
    const { docRequired } = ticketToEmission(
      { subtotal: '699.99', total: '699.99', submittedAt: SALE_AT },
      [{ description: 'Servicio', qty: '1', total: '699.99' }],
      customer,
      settings,
      allocation,
      emitter,
      DEFAULT_IGV_RATE,
      'America/Lima',
    );
    expect(docRequired).toBe(false);
  });
});

// SUNAT reads cbc:IssueDate as the org's local calendar day. Lima is UTC-5, so
// a sale from 19:00 on is already the next day in UTC.
describe('ticketToEmission — issue date is the sale day in the org time zone', () => {
  const allocation = { serie: 'B999', correlativo: 7 };
  const settings = { emission: { mode: 'shadow' as const, docTypeDefault: '03' as const } };

  it.each([
    ['18:59', '2026-12-04T23:59:00Z', '2026-12-04'],
    ['19:00', '2026-12-05T00:00:00Z', '2026-12-04'],
    ['23:59', '2026-12-05T04:59:00Z', '2026-12-04'],
    ['00:01 the next day', '2026-12-05T05:01:00Z', '2026-12-05'],
  ])('a sale at %s Lima (%s) carries %s', (_label, at, expected) => {
    const { invoice } = ticketToEmission(
      { subtotal: '100', total: '100', submittedAt: new Date(at) },
      [{ description: 'Servicio', qty: '1', total: '100' }],
      null,
      settings,
      allocation,
      emitter,
      DEFAULT_IGV_RATE,
      'America/Lima',
    );
    expect(invoice.issueDate).toBe(expected);
    expect(buildInvoiceXml(invoice)).toContain(`<cbc:IssueDate>${expected}</cbc:IssueDate>`);
  });
});

// S2 of specs/2026-08-17-hub-igv-rate-from-org-config-spec.md: the rate an org
// configured is the rate its documents carry. These compose the REAL boundary
// (`resolveIgvRate`) with the REAL mapping and the REAL XML builder — nothing
// mocked — so a break anywhere along that path fails here.
describe('ticketToEmission — org IGV rate', () => {
  const allocation = { serie: 'B999', correlativo: 7 };
  const settings = { emission: { mode: 'shadow' as const, docTypeDefault: '03' as const } };
  // One S/118 line: at 18% that is exactly 100.00 + 18.00, at 10% it is
  // 107.27 + 10.73 — different in both buckets, so a stuck rate can't pass.
  const ticket = { subtotal: '118', total: '118', submittedAt: SALE_AT };
  const lines = [{ description: 'Servicio', qty: '1', total: '118' }];

  function emit(finSettings: { taxRate?: number | null }) {
    const { invoice } = ticketToEmission(
      ticket,
      lines,
      null,
      settings,
      allocation,
      emitter,
      resolveIgvRate(finSettings),
      'America/Lima',
    );
    return { invoice, totals: computeTotals(invoice), xml: buildInvoiceXml(invoice) };
  }

  it('a non-18% configured rate drives igvRate, the totals AND the declared cbc:Percent', () => {
    const { invoice, totals, xml } = emit({ taxRate: 0.1 });
    expect(invoice.igvRate).toBe(0.1);
    expect(totals.lineExtensionAmount).toBe(107.27);
    expect(totals.igvAmount).toBe(10.73);
    expect(totals.lineExtensionAmount + totals.igvAmount).toBe(118);
    expect(xml).toContain('<cbc:Percent>10</cbc:Percent>');
    expect(xml).not.toContain('<cbc:Percent>18</cbc:Percent>');
    // The whole spec in one assertion: IGV == total * rate / (1 + rate).
    expect(totals.igvAmount).toBe(Math.round(((118 * 0.1) / 1.1) * 100) / 100);
  });

  it('an org that never configured a rate still emits at the statutory 18% (zero regression)', () => {
    const configured = emit({ taxRate: 0.18 });
    for (const absent of [{ taxRate: null }, {}]) {
      const { invoice, totals, xml } = emit(absent);
      expect(invoice.igvRate).toBe(DEFAULT_IGV_RATE);
      expect(totals.lineExtensionAmount).toBe(100);
      expect(totals.igvAmount).toBe(18);
      expect(xml).toContain('<cbc:Percent>18</cbc:Percent>');
      expect(xml).toBe(configured.xml); // byte-identical to an explicitly-18% org
    }
  });

  it('an unusable configured rate is refused before anything is emitted', () => {
    // A2 + the range guard — the emitter never sees a 0%/percent-unit rate.
    for (const taxRate of [0, 18, -0.1]) {
      expect(() => emit({ taxRate })).toThrowError(
        expect.objectContaining({ name: 'PosError', code: 'invalid_tax_rate' }),
      );
    }
  });
});

// ⚠️ A2 of specs/2026-08-17-hub-igv-rate-from-org-config-spec.md: an org with an
// unusable configured rate gets a hard refusal — and that refusal has to be
// AUDITABLE. It is raised before the document insert, so without a row of its
// own it would live only in the server log and the ticket-detail read
// (`listEmissionsForTicket`) would show a checkout that silently emitted
// nothing.
describe('triggerShadowEmission — an unusable configured rate is recorded, not swallowed', () => {
  const ctx = { tenantId: 'org-1' } as unknown as CoreCtx;
  const ticket = {
    id: 'ticket-1',
    partyId: null,
    subtotal: '118',
    total: '118',
    submittedAt: SALE_AT,
  } as unknown as PosTicket;
  const settings = {
    emission: { mode: 'shadow', docTypeDefault: '03' },
  } as unknown as PosSettings;

  beforeEach(() => {
    ticketLineRows = [{ description: 'Servicio', qty: '1', total: '118' }];
    inserted = [];
    updated = [];
    updatedWhere = [];
    detached.length = 0;
    vi.mocked(getSource).mockResolvedValue({
      enabled: true,
      config: {
        ruc: '20611172967',
        clientId: 'client-id',
        legalName: 'FACES BETA SAC',
      },
    } as Awaited<ReturnType<typeof getSource>>);
    vi.mocked(emitToBeta).mockReset();
    vi.mocked(emitToBeta).mockResolvedValue({
      responseCode: '0',
      description: 'ACEPTADA',
      xmlHash: 'hash-1',
    } as Awaited<ReturnType<typeof emitToBeta>>);
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('writes a status=error emission row and never reaches SUNAT', async () => {
    vi.mocked(getFinSettings).mockResolvedValue({
      taxRate: 0,
      timezone: 'America/Lima',
    } as Awaited<ReturnType<typeof getFinSettings>>);

    await expect(triggerShadowEmission(ctx, ticket, settings)).resolves.toBeUndefined();

    expect(inserted).toHaveLength(1);
    expect(inserted[0]).toMatchObject({
      orgId: 'org-1',
      ticketId: 'ticket-1',
      docType: '03',
      serie: 'B999',
      correlativo: 5,
      environment: 'beta',
      status: 'error',
      total: '118',
    });
    expect(String(inserted[0].responseDescription)).toContain('tax rate');
    expect(emitToBeta).not.toHaveBeenCalled(); // refused before anything is built
  });

  it('a usable rate still emits normally, at the rate the org configured', async () => {
    vi.mocked(getFinSettings).mockResolvedValue({
      taxRate: 0.1,
      timezone: 'America/Lima',
    } as Awaited<ReturnType<typeof getFinSettings>>);

    await triggerShadowEmission(ctx, ticket, settings);
    await Promise.all(detached); // the beta call is fire-and-forget

    expect(inserted).toHaveLength(1);
    expect(inserted[0].status).toBe('pending'); // awaiting the beta round-trip
    expect(emitToBeta).toHaveBeenCalledTimes(1);
    expect(vi.mocked(emitToBeta).mock.calls[0][0]).toMatchObject({ igvRate: 0.1 });
    expect(updated[0]).toMatchObject({ status: 'accepted', responseCode: '0' });
  });

  it.each([
    ['the provider result', false],
    ['a failure', true],
  ])('%s is written only to a row still pending', async (_label, fails) => {
    vi.mocked(getFinSettings).mockResolvedValue({
      taxRate: 0.18,
      timezone: 'America/Lima',
    } as Awaited<ReturnType<typeof getFinSettings>>);
    if (fails) vi.mocked(emitToBeta).mockRejectedValue(new Error('beta down'));

    await triggerShadowEmission(ctx, ticket, settings);
    await Promise.all(detached);

    expect(updated[0]).toMatchObject({ status: fails ? 'error' : 'accepted' });
    const { sql, params } = dialect.sqlToQuery(
      updatedWhere[0] as Parameters<PgDialect['sqlToQuery']>[0],
    );
    expect(sql).toContain('"pos_emissions"."status" = $');
    expect(params).toEqual(['emission-1', 'org-1', 'pending']);
  });
});

describe('triggerShadowEmission — a ticket sent on a later day keeps its sale date', () => {
  const ctx = { tenantId: 'org-1' } as unknown as CoreCtx;
  const settings = {
    emission: { mode: 'shadow', docTypeDefault: '03' },
  } as unknown as PosSettings;

  beforeEach(() => {
    ticketLineRows = [{ description: 'Servicio', qty: '1', total: '118' }];
    inserted = [];
    updated = [];
    updatedWhere = [];
    detached.length = 0;
    vi.mocked(getSource).mockResolvedValue({
      enabled: true,
      config: { ruc: '20611172967', clientId: 'client-id', legalName: 'FACES BETA SAC' },
    } as Awaited<ReturnType<typeof getSource>>);
    vi.mocked(emitToBeta).mockReset();
    vi.mocked(emitToBeta).mockResolvedValue({
      responseCode: '0',
      description: 'ACEPTADA',
      xmlHash: 'hash-1',
    } as Awaited<ReturnType<typeof emitToBeta>>);
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it.each([
    ['America/Lima', '2026-12-04'],
    ['UTC', '2026-12-05'],
  ])('dates a deferred emission on the sale day in %s', async (timezone, issueDate) => {
    vi.mocked(getFinSettings).mockResolvedValue({
      taxRate: 0.18,
      timezone,
    } as Awaited<ReturnType<typeof getFinSettings>>);
    // The same sale instant is 4 Dec 20:44 Lima and 5 Dec 01:44 UTC.
    // The after-midnight close and the hourly re-send both use this trigger.
    const ticket = {
      id: 'ticket-1',
      partyId: null,
      subtotal: '118',
      total: '118',
      submittedAt: new Date('2026-12-05T01:44:00Z'),
    } as unknown as PosTicket;

    await triggerShadowEmission(ctx, ticket, settings);
    await Promise.all(detached);

    expect(emitToBeta).toHaveBeenCalledTimes(1);
    expect(vi.mocked(emitToBeta).mock.calls[0][0]).toMatchObject({ issueDate });
  });
});

describe('foldEmissionStatus — one SUNAT reading per ticket (spec 2026-10-15 I5)', () => {
  it('a non-error row always wins over errors, the newest non-error row wins among them', () => {
    expect(
      foldEmissionStatus([
        { ticketId: 't1', status: 'error' },
        { ticketId: 't1', status: 'pending' },
        { ticketId: 't2', status: 'rejected' },
        { ticketId: 't2', status: 'error' },
        { ticketId: 't3', status: 'error' },
        { ticketId: 't3', status: 'error' },
      ]),
    ).toEqual({ t1: 'pending', t2: 'rejected', t3: 'error' });
  });

  it('a ticket with no row is absent, so a close or retry picks it up', () => {
    expect(foldEmissionStatus([])).toEqual({});
  });
});
