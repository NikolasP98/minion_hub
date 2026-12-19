import { describe, it, expect, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

// The scans only use tx.execute — return the fixture rows for every query,
// and record every query object so owner-scope tests can inspect its SQL.
let fixtureRows: unknown[] = [];
let executedQueries: SQL[] = [];
vi.mock('$server/db/with-org-core', () => ({
  withOrgCore: (_ctx: unknown, fn: (tx: unknown) => unknown) =>
    fn({
      execute: async (q: SQL) => {
        executedQueries.push(q);
        return fixtureRows;
      },
    }),
}));

import {
  findBlanks,
  findDuplicates,
  scanStandardization,
  applyStandardization,
} from './crm-cleanup.service';
import type { CoreCtx } from '$server/auth/core-ctx';

const ctx = { tenantId: 'org-1' } as unknown as CoreCtx;
const dialect = new PgDialect();
function sqlOf(q: SQL) {
  return dialect.sqlToQuery(q);
}

const blankRow = {
  id: 'c1',
  display_name: '.',
  dni: '12345678',
  phone: '997703234',
  messages: 3,
  identities: [
    { channel: 'whatsapp', value: '997703234', externalId: '51997703234', handle: '997703234' },
  ],
};

const dupRows = [
  {
    id: 'c1',
    display_name: 'Ana Perez',
    dni: '12345678',
    phone: '997703234',
    custom_fields: { dni: '12345678', distrito: 'Lima' },
    messages: 3,
    identities: [
      { channel: 'whatsapp', value: '997703234', externalId: '51997703234', handle: '997703234' },
    ],
  },
  {
    id: 'c2',
    display_name: 'Ana P.',
    dni: '12345678',
    phone: '997703235',
    custom_fields: {},
    messages: 1,
    identities: [],
  },
];

describe('cleanup scans: field-level PII masking', () => {
  it('findBlanks returns raw PII for an unmasked caller', async () => {
    fixtureRows = [blankRow];
    const [b] = await findBlanks(ctx);
    expect(b.dni).toBe('12345678');
    expect(b.phone).toBe('997703234');
    expect(b.identities[0].handle).toBe('997703234');
  });

  it('findBlanks redacts dni, phone, and every identity field when masked', async () => {
    fixtureRows = [blankRow];
    const [b] = await findBlanks(ctx, { maskSensitive: true });
    expect(b.dni).not.toContain('1234567');
    expect(b.phone).not.toContain('99770');
    for (const i of b.identities) {
      expect(i.value).not.toContain('99770');
      expect(i.externalId).not.toContain('99770');
      expect(i.handle).not.toContain('99770');
    }
    // Redaction keeps a recognizable tail, not the full value.
    expect(b.dni).toMatch(/•/);
  });

  it('findDuplicates redacts contacts, custom_fields PII keys, and the DNI group key when masked', async () => {
    fixtureRows = dupRows;
    const groups = await findDuplicates(ctx, { maskSensitive: true });
    const dniGroup = groups.find((g) => g.reason === 'dni');
    expect(dniGroup).toBeDefined();
    expect(dniGroup!.key).not.toBe('12345678');
    for (const c of dniGroup!.contacts) {
      expect(c.dni).not.toBe('12345678');
      expect(String(c.customFields['dni'] ?? '')).not.toBe('12345678');
      for (const i of c.identities) {
        expect(i.value).not.toContain('99770');
        expect(i.handle ?? '').not.toContain('99770');
      }
    }
    // Non-PII custom fields survive untouched.
    expect(dniGroup!.contacts[0].customFields['distrito']).toBe('Lima');
  });

  it('withholds automatic Funnel reasons from duplicate groups only while Instagram is Off', async () => {
    const automatic = { auto: true, reason: 'synthetic automatic' };
    const manual = { auto: false, reason: 'synthetic manual' };
    fixtureRows = dupRows.map((row, index) => ({
      ...row,
      custom_fields: { ...row.custom_fields, _funnel: index === 0 ? automatic : manual },
    }));
    const fields = async (instagramOff: boolean) =>
      (await findDuplicates(ctx, { instagramOff }))[0].contacts.map(
        (row) => row.customFields._funnel,
      );
    expect(await fields(false)).toEqual([automatic, manual]);
    expect(await fields(true)).toEqual([undefined, manual]);
    expect(await fields(false)).toEqual([automatic, manual]);
  });

  it('findDuplicates leaves everything raw for an unmasked caller', async () => {
    fixtureRows = dupRows;
    const groups = await findDuplicates(ctx);
    const dniGroup = groups.find((g) => g.reason === 'dni');
    expect(dniGroup!.key).toBe('12345678');
    expect(dniGroup!.contacts[0].dni).toBe('12345678');
  });
});

const OWNED_CONTACT_ID = '00000000-0000-4000-8000-000000000001';

describe('scanStandardization: owner scope', () => {
  it('adds an owner_id predicate when ownerId is passed', async () => {
    executedQueries = [];
    fixtureRows = [];
    await scanStandardization(ctx, 'owner-1');
    const { sql, params } = sqlOf(executedQueries[0]);
    expect(sql).toContain('owner_id');
    expect(params).toContain('owner-1');
  });

  it('has no owner_id predicate without an ownerId', async () => {
    executedQueries = [];
    fixtureRows = [];
    await scanStandardization(ctx);
    const { sql } = sqlOf(executedQueries[0]);
    expect(sql).not.toContain('owner_id');
  });
});

describe('applyStandardization: owner scope', () => {
  it('restricts the update to owned contacts and reports skips when ownerId is passed', async () => {
    executedQueries = [];
    // Simulate: 1 of the 2 submitted fixes belongs to another owner and is
    // dropped by the scoped predicate (only OWNED_CONTACT_ID comes back).
    fixtureRows = [{ id: OWNED_CONTACT_ID }];
    const result = await applyStandardization(
      ctx,
      [
        { contactId: OWNED_CONTACT_ID, name: 'Ana Perez' },
        { contactId: '00000000-0000-4000-8000-000000000002', name: 'Other Owner' },
      ],
      'owner-1',
    );
    expect(result).toEqual({ updated: 1, skipped: 1 });
    const { sql, params } = sqlOf(executedQueries[0]);
    expect(sql).toContain('owner_id');
    expect(params).toContain('owner-1');
  });

  it('has no owner_id predicate without an ownerId', async () => {
    executedQueries = [];
    fixtureRows = [{ id: OWNED_CONTACT_ID }];
    await applyStandardization(ctx, [{ contactId: OWNED_CONTACT_ID, name: 'Ana Perez' }]);
    const { sql } = sqlOf(executedQueries[0]);
    expect(sql).not.toContain('owner_id');
  });
});

// Production (2026-10-12 → 2026-12-04): the per-contact message count joined the
// whole `messages` ledger on every call (10.7 s / 9.2 s mean). The count is
// already kept exact at commit in `crm_contact_activity_stats.message_count`.
describe('cleanup scans: message counts come from the activity counts table', () => {
  for (const [name, scan] of [
    ['findDuplicates', () => findDuplicates(ctx)],
    ['findBlanks', () => findBlanks(ctx)],
  ] as const) {
    it(`${name} reads crm_contact_activity_stats and never scans messages`, async () => {
      executedQueries = [];
      fixtureRows = [];
      await scan();
      const { sql } = sqlOf(executedQueries[0]);
      expect(sql).toContain('crm_contact_activity_stats');
      expect(sql).toMatch(/coalesce\(s\.message_count, 0\) as messages/);
      expect(sql).not.toMatch(/\bmessages m\b/);
    });
  }

  it('findBlanks orders most-active first with a stable contact-id tie-break', async () => {
    executedQueries = [];
    fixtureRows = [];
    await findBlanks(ctx);
    const { sql } = sqlOf(executedQueries[0]);
    expect(sql).toMatch(/order by coalesce\(s\.message_count, 0\) desc, c\.id/);
  });

  it('keeps the message count the database returns', async () => {
    fixtureRows = [{ ...blankRow, messages: '42' }];
    const [b] = await findBlanks(ctx);
    expect(b.messages).toBe(42);
  });
});
