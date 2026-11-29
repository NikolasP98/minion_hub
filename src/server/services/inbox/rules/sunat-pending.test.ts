import { describe, it, expect, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

const executed: SQL[] = [];
const state = vi.hoisted(() => ({
  counts: [{ rejected: 2, pending: 1, lastMessage: 'Client.3105' as string | null }],
}));
const tx = {
  execute: vi.fn(async (q: SQL) => {
    executed.push(q);
    return state.counts;
  }),
  select: () => ({
    from: () => ({ where: async () => [{ dedupeKey: 'sunat-pending:org-1:old:1:1' }] }),
  }),
};
vi.mock('$server/db/with-org-core', () => ({
  withOrgCore: (_ctx: unknown, fn: (t: unknown) => unknown) => fn(tx),
}));
vi.mock('$server/services/pos/settings', async (orig) => ({
  ...(await orig<typeof import('$server/services/pos/settings')>()),
  getPosSettingsInTx: async () => ({
    emission: { mode: 'shadow' },
    methods: [
      { id: 'card', sunat: true },
      { id: 'cash', sunat: false },
    ],
  }),
}));

import { pendingBody, sunatPendingRule } from './sunat-pending';

const now = new Date('2026-11-29T12:00:00Z');

describe('Pendiente SUNAT rule (spec 148 S2)', () => {
  it('counts in SQL, bounded to shifts closed 1 h – 7 d ago, excluding undeclared tenders', async () => {
    const r = await sunatPendingRule.evaluate({ db: {} as never, tenantId: 'org-1' }, now);
    const { sql, params } = new PgDialect().sqlToQuery(executed[0]);
    expect(sql).toContain('count(*) filter');
    expect(sql).toContain('s.closed_at >=');
    expect(params).toContainEqual(new Date('2026-11-22T12:00:00Z'));
    expect(params).toContain('cash');
    expect(r.upserts[0]).toMatchObject({
      kind: 'pos.sunat_pending',
      severity: 'critical',
      dedupeKey: 'sunat-pending:org-1:2026-11-29:2:1',
    });
    expect(r.resolve).toEqual(['sunat-pending:org-1:old:1:1']);
  });

  it('resolves everything when the counts are zero', async () => {
    state.counts = [{ rejected: 0, pending: 0, lastMessage: null }];
    const r = await sunatPendingRule.evaluate({ db: {} as never, tenantId: 'org-1' }, now);
    expect(r.upserts).toEqual([]);
    expect(r.resolve).toEqual(['sunat-pending:org-1:old:1:1']);
  });

  it('writes the two counts and the latest SUNAT message', () => {
    expect(pendingBody({ rejected: 2, pending: 1, lastMessage: 'Client.3105' })).toBe(
      '2 rechazados por SUNAT (último: Client.3105) · 1 por enviar',
    );
    expect(pendingBody({ rejected: 0, pending: 3, lastMessage: null })).toBe('3 por enviar');
  });
});
