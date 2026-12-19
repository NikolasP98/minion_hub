import { describe, expect, it, vi } from 'vitest';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { CoreTx } from '$server/db/with-org-core';
import { rankOffers, readPosNextOffers, type OfferSuggestion } from './pos-next-offers.service';

it('consumes the admitted party reference without doing another contact lookup or acquiring a connection', async () => {
  const execute = vi.fn<(query: SQL) => Promise<unknown[]>>().mockResolvedValue([]);
  const id = 'verified-contact';
  const partyId = 'verified-party';
  await expect(
    readPosNextOffers({ execute } as unknown as CoreTx, { id, partyId }),
  ).resolves.toEqual({
    bought: [],
    suggestions: [],
    topSellers: [],
  });
  expect(execute).toHaveBeenCalledTimes(2);
  const query = new PgDialect().sqlToQuery(execute.mock.calls[0][0]);
  expect(query.sql).toContain('from pos_tickets');
  expect(query.sql).toContain('p.org_id = t.org_id');
  expect(query.params).toEqual([id, partyId, partyId]);
});

const queue: unknown[][] = [];
const executed: SQL[] = [];
const tx = {
  execute: vi.fn(async (q: SQL) => {
    executed.push(q);
    return queue.shift() ?? [];
  }),
};
const dialect = new PgDialect();
const s = (name: string, coBuyers: number, unitPrice: number | null): OfferSuggestion => ({
  productId: name,
  name,
  category: null,
  unitPrice,
  coBuyers,
});

describe('rankOffers', () => {
  it('orders by co-buyers, then step-up price ascending, then the rest', () => {
    const out = rankOffers(
      [s('cheap', 0, 10), s('mid', 0, 60), s('top', 0, 90), s('popular', 3, 5), s('nil', 0, null)],
      50,
    );
    expect(out.map((o) => o.name)).toEqual(['popular', 'mid', 'top', 'cheap', 'nil']);
  });
  it('caps at 5', () => {
    expect(
      rankOffers(
        Array.from({ length: 9 }, (_, i) => s('p' + i, 0, i)),
        0,
      ),
    ).toHaveLength(5);
  });
});

describe('readPosNextOffers', () => {
  it('maps bought + suggestions and only reads submitted tickets / active products', async () => {
    executed.length = 0;
    queue.push(
      [{ id: 'p1', name: 'P1', qty: '2', last_at: '2026-10-01T00:00:00Z', unit_price: '50' }],
      [{ id: 'p2', name: 'P2', category: null, unit_price: '70', buyers: '3' }],
    );
    const r = await readPosNextOffers(tx as unknown as CoreTx, { id: 'c-x', partyId: null });
    expect(r.bought).toEqual([
      { productId: 'p1', name: 'P1', qty: 2, lastAt: '2026-10-01T00:00:00.000Z' },
    ]);
    expect(r.suggestions[0]).toMatchObject({ productId: 'p2', coBuyers: 3, unitPrice: 70 });
    expect(r.topSellers).toEqual([]);
    const sqlTexts = executed.map((q) => dialect.sqlToQuery(q).sql);
    expect(sqlTexts[0]).toContain("t.status = 'submitted'");
    expect(sqlTexts[1]).toContain('p.active');
  });

  it('falls back to top sellers (90d) when the contact has no history', async () => {
    executed.length = 0;
    queue.push([], [{ id: 'p9', name: 'Best', category: 'c', unit_price: '10', buyers: '7' }]);
    const r = await readPosNextOffers(tx as unknown as CoreTx, { id: 'c-new', partyId: null });
    expect(r.bought).toEqual([]);
    expect(r.topSellers).toEqual([
      { productId: 'p9', name: 'Best', category: 'c', unitPrice: 10, coBuyers: 7 },
    ]);
    expect(dialect.sqlToQuery(executed[1]).sql).toContain("interval '90 days'");
  });
});
