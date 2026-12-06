import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { configureCache, createBackend } from '@minion-stack/cache';

// Channel-account statistics (`listLedgerAccounts`) aggregate the org's whole
// `messages` ledger: 49.5 s mean in production (2026-10-12 → 2026-12-04). These
// tests count how often that aggregate runs, against a real in-memory cache.
const dialect = new PgDialect();
const state = vi.hoisted(() => ({
  ledgerRuns: [] as string[],
  ledger: new Map<string, Array<Record<string, unknown>>>(),
  settings: new Map<string, Record<string, unknown>>(),
}));

vi.mock('./crm-settings.service', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  readCrmSettingsValue: async (ctx: { tenantId: string }) => state.settings.get(ctx.tenantId) ?? {},
}));

vi.mock('$server/db/with-org-core', () => ({
  withOrgCore: async (ctx: { tenantId: string }, fn: (tx: unknown) => unknown) =>
    fn({
      execute: async (q: SQL) => {
        const { sql } = dialect.sqlToQuery(q);
        if (!/from messages m/.test(sql)) throw new Error(`unexpected query: ${sql}`);
        state.ledgerRuns.push(ctx.tenantId);
        return state.ledger.get(ctx.tenantId) ?? [];
      },
      // Scope save: insert … on conflict do update … returning — store the new
      // value (no concurrent writer here, so the compare-and-set always wins).
      insert: () => ({
        values: (row: { orgId: string; value: Record<string, unknown> }) => ({
          onConflictDoUpdate: () => ({
            returning: async () => {
              state.settings.set(row.orgId, { ...state.settings.get(row.orgId), ...row.value });
              return [{ orgId: row.orgId }];
            },
          }),
        }),
      }),
    }),
}));

import {
  addCrmAccount,
  getAccountScope,
  removeCrmAccount,
  updateCrmAccount,
} from './crm-contacts.service';

const ctxA = { tenantId: 'org-a', db: {} } as never;
const ctxB = { tenantId: 'org-b', db: {} } as never;
const waRow = (accountId: string, contacts: number) => ({
  channel: 'whatsapp',
  account_id: accountId,
  contacts,
  last_active: '2026-12-01T10:00:00.000Z',
});

beforeEach(() => {
  configureCache({
    namespace: `crm-ledger-${crypto.randomUUID()}`,
    backend: createBackend({ backend: 'memory' }),
  });
  state.ledgerRuns.length = 0;
  state.ledger.clear();
  state.settings.clear();
  state.ledger.set('org-a', [waRow('51911', 40)]);
  state.ledger.set('org-b', [waRow('51922', 7)]);
  state.settings.set('org-a', {
    accounts: [{ channel: 'whatsapp', accountId: '51911', label: null, paused: false }],
  });
  state.settings.set('org-b', {
    accounts: [{ channel: 'whatsapp', accountId: '51922', label: null, paused: false }],
  });
});

describe('getAccountScope: channel statistics are cached', () => {
  it('runs the ledger aggregate once for repeated reads', async () => {
    const first = await getAccountScope(ctxA);
    const second = await getAccountScope(ctxA);
    expect(state.ledgerRuns).toEqual(['org-a']);
    expect(second).toEqual(first);
    expect(first.added[0]).toMatchObject({ accountId: '51911', contacts: 40 });
  });

  it("shows the user's own rename and pause without re-running the aggregate", async () => {
    await getAccountScope(ctxA);
    await updateCrmAccount(ctxA, 'whatsapp', '51911', { label: 'Recepción', paused: true });
    const after = await getAccountScope(ctxA);
    expect(after.added[0]).toMatchObject({
      accountId: '51911',
      label: 'Recepción',
      paused: true,
      contacts: 40,
    });
    expect(state.ledgerRuns).toEqual(['org-a']);
  });

  it('moves a removed account back to available at once', async () => {
    await getAccountScope(ctxA);
    await removeCrmAccount(ctxA, 'whatsapp', '51911');
    const after = await getAccountScope(ctxA);
    expect(after.added).toEqual([]);
    expect(after.available).toMatchObject([{ accountId: '51911', contacts: 40 }]);
    expect(state.ledgerRuns).toEqual(['org-a']);
  });

  it('keeps each tenant on its own cache entry', async () => {
    const a = await getAccountScope(ctxA);
    const b = await getAccountScope(ctxB);
    expect(state.ledgerRuns).toEqual(['org-a', 'org-b']);
    expect(a.added.map((x) => x.accountId)).toEqual(['51911']);
    expect(b.added.map((x) => x.accountId)).toEqual(['51922']);
  });
});

describe('legacy first account write', () => {
  it('materializes the scope from the live ledger, never the cached one', async () => {
    state.settings.set('org-a', {}); // legacy: no saved account list
    await getAccountScope(ctxA); // warms the cache with one account
    state.ledger.set('org-a', [waRow('51911', 40), waRow('51933', 2)]); // a second account starts messaging

    await addCrmAccount(ctxA, 'instagram', 'ig-1');

    expect(state.ledgerRuns).toEqual(['org-a', 'org-a']);
    const saved = state.settings.get('org-a')?.accounts as Array<{ accountId: string }>;
    expect(saved.map((a) => a.accountId)).toEqual(['51911', '51933', 'ig-1']);
  });
});
