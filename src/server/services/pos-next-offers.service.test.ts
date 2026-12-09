import { expect, it, vi } from 'vitest';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { CoreTx } from '$server/db/with-org-core';
import { readPosNextOffers } from './pos-next-offers.service';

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
