import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { configureCache, createBackend } from '@minion-stack/cache';

// The CRM account scope is one JSON list in crm_settings. These tests run the
// real compare-and-set SQL on an embedded Postgres (PGlite) and force the
// race: a second save commits between the first save's read and its write.
const h = vi.hoisted(() => ({
  db: null as unknown,
  calls: 0,
  failCall: 0, // 1-based withOrgCore call that throws; 0 = none
  afterCall: null as null | { call: number; run: () => Promise<void> },
}));

vi.mock('$server/db/with-org-core', () => ({
  withOrgCore: async (_ctx: unknown, fn: (tx: unknown) => unknown) => {
    const call = ++h.calls;
    if (call === h.failCall) throw new Error('connection reset');
    const result = await fn(h.db);
    if (h.afterCall?.call === call) {
      const { run } = h.afterCall;
      h.afterCall = null;
      await run();
    }
    return result;
  },
}));

import {
  addCrmAccount,
  ensureAccountInScope,
  removeCrmAccount,
  syncContactsFromLedger,
  updateCrmAccount,
} from './crm-contacts.service';

const ctx = { tenantId: 'org-a', db: {} } as never;
let client: PGlite;

const wa = (accountId: string, paused = false) => ({
  channel: 'whatsapp',
  accountId,
  label: null,
  paused,
});

async function saved(): Promise<Record<string, unknown> | undefined> {
  const { rows } = await client.query<{ value: Record<string, unknown> }>(
    `select value from crm_settings where org_id = 'org-a'`,
  );
  return rows[0]?.value;
}

async function seed(value: Record<string, unknown>) {
  await client.query(`insert into crm_settings (org_id, value) values ('org-a', $1)`, [
    JSON.stringify(value),
  ]);
}

beforeEach(async () => {
  configureCache({
    namespace: `crm-scope-save-${crypto.randomUUID()}`,
    backend: createBackend({ backend: 'memory' }),
  });
  client = new PGlite();
  const db = drizzle(client);
  // postgres.js (production) returns rows from execute(); PGlite returns { rows }.
  h.db = new Proxy(db, {
    get: (target, prop, receiver) =>
      prop === 'execute'
        ? async (q: Parameters<typeof db.execute>[0]) => (await target.execute(q)).rows
        : Reflect.get(target, prop, receiver),
  });
  h.calls = 0;
  h.failCall = 0;
  h.afterCall = null;
  await client.exec(`
    create table crm_settings (
      org_id text primary key,
      value jsonb not null default '{}'::jsonb,
      updated_at timestamptz not null default now()
    );
    create table messages (
      org_id text, channel text, account_id text, sender_id text, direction text,
      is_bot boolean, is_group boolean, occurred_at timestamptz, created_at timestamptz
    );
  `);
});

describe('CRM account scope: overlapping saves', () => {
  it('a pause and an add that overlap both land', async () => {
    await seed({
      accounts: [wa('51911')],
      winAnalysis: { k: 1 },
      businessDescription: 'a bakery',
    });
    // Call 1 is the pause's read; the add runs to completion right after it.
    h.afterCall = { call: 1, run: () => addCrmAccount(ctx, 'instagram', 'ig-1') };

    await updateCrmAccount(ctx, 'whatsapp', '51911', { paused: true });

    const value = await saved();
    expect(value?.accounts).toEqual([
      wa('51911', true),
      { channel: 'instagram', accountId: 'ig-1', label: null, paused: false },
    ]);
    expect(value?.winAnalysis).toEqual({ k: 1 });
    // Managers may save accounts but not this text.
    expect(value?.businessDescription).toBe('a bakery');
  });

  it('a Meta connect that overlaps a remove keeps both changes', async () => {
    await seed({ accounts: [wa('51911'), wa('51922')] });
    h.afterCall = {
      call: 1,
      run: () => ensureAccountInScope(ctx, 'messenger', 'page-1', 'FACES Page'),
    };

    await removeCrmAccount(ctx, 'whatsapp', '51922');

    expect((await saved())?.accounts).toEqual([
      wa('51911'),
      { channel: 'messenger', accountId: 'page-1', label: 'FACES Page', paused: false },
    ]);
  });

  it('gives up with 409 after three lost races and writes nothing of its own', async () => {
    await seed({ accounts: [wa('51911')] });
    let n = 0;
    const interfere = async () => {
      n++;
      await client.query(
        `update crm_settings set value = jsonb_set(value, '{accounts,0,label}', to_jsonb($1::text))`,
        [`other-${n}`],
      );
    };
    // Reads are calls 1, 3, 5 (each followed by a failed write): interfere after each read.
    h.afterCall = {
      call: 1,
      run: async () => {
        await interfere();
        h.afterCall = {
          call: 3,
          run: async () => {
            await interfere();
            h.afterCall = { call: 5, run: interfere };
          },
        };
      },
    };

    await expect(
      updateCrmAccount(ctx, 'whatsapp', '51911', { paused: true }),
    ).rejects.toMatchObject({ status: 409 });
    expect((await saved())?.accounts).toEqual([{ ...wa('51911'), label: 'other-3' }]);
  });

  it('a first save on an org with no row materializes the ledger and adds the account', async () => {
    await client.exec(`
      insert into messages values
        ('org-a', 'whatsapp', '51911', 's1', 'inbound', false, false, now(), now());
    `);

    await addCrmAccount(ctx, 'instagram', 'ig-1');

    expect((await saved())?.accounts).toEqual([
      wa('51911'),
      { channel: 'instagram', accountId: 'ig-1', label: null, paused: false },
    ]);
  });

  it('a Meta connect leaves a legacy org (no saved list) alone', async () => {
    await ensureAccountInScope(ctx, 'messenger', 'page-1', null);
    expect(await saved()).toBeUndefined();
  });
});

describe('CRM account scope: a failed read changes nothing', () => {
  const before = { accounts: [wa('51911'), wa('51922', true)] };

  beforeEach(async () => {
    await seed(before);
    h.failCall = 1; // the settings read
  });

  it.each([
    ['add', () => addCrmAccount(ctx, 'instagram', 'ig-1')],
    ['remove', () => removeCrmAccount(ctx, 'whatsapp', '51911')],
    ['pause', () => updateCrmAccount(ctx, 'whatsapp', '51911', { paused: true })],
    ['Meta connect', () => ensureAccountInScope(ctx, 'messenger', 'page-1', null)],
  ])('%s rejects and leaves the saved list as it was', async (_name, save) => {
    await expect(save()).rejects.toThrow('connection reset');
    expect(await saved()).toEqual(before);
  });

  it('the harvest is skipped instead of widening to every account', async () => {
    await expect(syncContactsFromLedger(ctx)).rejects.toThrow('connection reset');
    expect(h.calls).toBe(1); // no harvest transaction ran
  });
});
