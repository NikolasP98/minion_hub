import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * `insertNotifications` against a real embedded PostgreSQL (PGlite) with the
 * production partial unique index on `dedupe_key`, so the batch's dedupe and
 * chunking are proven on real SQL. Column types follow
 * supabase/migrations/20261011100000_app_notifications.sql.
 */

const client = new PGlite();
let inserts = 0;
let transactions = 0;
const orm = drizzle(client, {
  logger: {
    logQuery: (query) => {
      if (/^insert into "app_notifications"/i.test(query)) inserts++;
    },
  },
});

vi.mock('$server/db/with-org-core', () => ({
  withOrgCore: async (_scope: unknown, fn: (tx: unknown) => unknown) => {
    transactions++;
    return orm.transaction(async (tx) => fn(tx));
  },
}));
vi.mock('$server/services/rbac.service', () => ({ listOrgCapabilityKeys: vi.fn() }));

import { insertNotifications, type Draft } from './inbox.service';

const ORG = 'org-inbox-batch';
const ctx = { db: orm, tenantId: ORG } as never;

beforeAll(async () => {
  await client.exec(`
    create table app_notifications (
      id uuid primary key default gen_random_uuid(),
      scope text not null, org_id text, capability text, profile_id uuid,
      kind text not null, severity text not null default 'info',
      title text not null, body text, href text,
      subject_type text, subject_id text, dedupe_key text,
      data jsonb not null default '{}'::jsonb,
      created_at timestamptz not null default now(),
      expires_at timestamptz, resolved_at timestamptz
    );
    create unique index app_notifications_dedupe_key_uniq
      on app_notifications (dedupe_key) where dedupe_key is not null;
  `);
});

afterAll(async () => {
  await client.close();
});

beforeEach(async () => {
  await client.exec('truncate app_notifications');
  inserts = 0;
  transactions = 0;
});

function drafts(n: number, prefix = 'k'): Draft[] {
  return Array.from({ length: n }, (_, i) => ({
    scope: 'role',
    orgId: ORG,
    capability: 'pos:manage',
    kind: 'test.batch',
    severity: 'warning',
    title: `t${i}`,
    body: 'b',
    href: '/inbox',
    subjectType: 'thing',
    subjectId: String(i),
    dedupeKey: `${prefix}:${i}`,
    data: { i },
  }));
}

async function count(): Promise<number> {
  const { rows } = await client.query<{ n: number }>(
    'select count(*)::int as n from app_notifications',
  );
  return rows[0].n;
}

describe('insertNotifications (real SQL)', () => {
  it('a second tick with the same conditions inserts nothing and keeps one row per key', async () => {
    expect(await insertNotifications(ctx, drafts(3))).toBe(3);
    expect(await insertNotifications(ctx, drafts(3))).toBe(0);
    expect(await count()).toBe(3);
  });

  it('keeps every column the single-row producer writes', async () => {
    await insertNotifications(ctx, drafts(1));
    const { rows } = await client.query(
      `select scope, org_id, capability, kind, severity, title, body, href,
              subject_type, subject_id, dedupe_key, data from app_notifications`,
    );
    expect(rows[0]).toEqual({
      scope: 'role',
      org_id: ORG,
      capability: 'pos:manage',
      kind: 'test.batch',
      severity: 'warning',
      title: 't0',
      body: 'b',
      href: '/inbox',
      subject_type: 'thing',
      subject_id: '0',
      dedupe_key: 'k:0',
      data: { i: 0 },
    });
  });

  it('does not re-fire a key whose row was resolved', async () => {
    await insertNotifications(ctx, drafts(1));
    await client.exec(`update app_notifications set resolved_at = now()`);
    expect(await insertNotifications(ctx, drafts(1))).toBe(0);
    expect(await count()).toBe(1);
  });

  it('absorbs a key repeated inside one batch', async () => {
    const [d] = drafts(1);
    expect(await insertNotifications(ctx, [d, { ...d, title: 'again' }])).toBe(1);
    expect(await count()).toBe(1);
  });

  it('inserts a draft without a dedupe key every time, as the single-row producer does', async () => {
    const [d] = drafts(1);
    const keyless = { ...d, dedupeKey: null };
    await insertNotifications(ctx, [keyless]);
    await insertNotifications(ctx, [keyless]);
    expect(await count()).toBe(2);
  });

  it('writes more than 5,000 drafts in one transaction of ⌈N/1,000⌉ insert statements', async () => {
    expect(await insertNotifications(ctx, drafts(5_001))).toBe(5_001);
    expect(await count()).toBe(5_001);
    expect(transactions).toBe(1);
    expect(inserts).toBe(6);
  });

  it('opens no transaction for an empty batch', async () => {
    expect(await insertNotifications(ctx, [])).toBe(0);
    expect(transactions).toBe(0);
  });
});
