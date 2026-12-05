import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  failed: 0,
  existing: [] as Array<{ kind: string; dedupeKey: string }>,
  config: {} as Record<string, unknown>,
  catalog: null as null | { accounts: unknown[] },
  catalogCalls: 0,
}));
vi.mock('$server/db/with-org-core', () => ({
  withOrgCore: async (_ctx: unknown, fn: (tx: unknown) => unknown) =>
    fn({
      execute: async () => [{ n: h.failed }],
      select: () => ({ from: () => ({ where: async () => h.existing }) }),
    }),
}));
vi.mock('$server/services/reminder-config.service', async (orig) => ({
  ...(await orig<object>()),
  getReminderConfig: async () => h.config,
}));
vi.mock('$server/services/crm-channels.service', () => ({
  getChannelCatalog: async () => {
    h.catalogCalls += 1;
    return h.catalog;
  },
}));

import { ACCOUNT_UNLINKED, SEND_FAILED, remindersFailingRule } from './reminders-failing';

const NOW = new Date('2026-12-05T14:00:00Z');
const ctx = (org: string) => ({ db: {} as never, tenantId: org });
const acct = (accountId: string, linked: boolean | null, name: string | null = null) => ({
  channel: 'whatsapp',
  accountId,
  name,
  phone: null,
  enabled: true,
  linked,
});
const on = (accountId = '51900000833') => ({
  enabled: true,
  channels: [{ channel: 'whatsapp', accountId }],
  channel: 'whatsapp',
  accountId: null,
});

beforeEach(() => {
  h.failed = 0;
  h.existing = [];
  h.config = on();
  h.catalog = { accounts: [acct('51900000833', true, 'Faces Sculptors')] };
  h.catalogCalls = 0;
});

describe('reminders.failing inbox rule', () => {
  it('25 failed sends in the last hour raise ONE notice for the org, not 25', async () => {
    h.failed = 25;
    const r = await remindersFailingRule.evaluate(ctx('org-1'), NOW);
    expect(r.upserts).toHaveLength(1);
    expect(r.upserts[0]).toMatchObject({
      kind: SEND_FAILED,
      orgId: 'org-1',
      capability: 'scheduling:manage',
      href: '/scheduling/reminders',
      dedupeKey: `${SEND_FAILED}:org-1:2026-12-05`,
    });
    expect(r.upserts[0]!.body).toContain('25 recordatorios no se enviaron');
  });

  it('each org gets its own notice; the same org on a later tick reuses its key (one per day)', async () => {
    h.failed = 3;
    const a = await remindersFailingRule.evaluate(ctx('org-1'), NOW);
    const b = await remindersFailingRule.evaluate(ctx('org-2'), NOW);
    const again = await remindersFailingRule.evaluate(
      ctx('org-1'),
      new Date('2026-12-05T14:30:00Z'),
    );
    expect(a.upserts[0]!.dedupeKey).not.toBe(b.upserts[0]!.dedupeKey);
    expect(again.upserts[0]!.dedupeKey).toBe(a.upserts[0]!.dedupeKey);
  });

  it('the chosen account not linked raises one unlinked notice naming it', async () => {
    h.config = on('51906090526');
    h.catalog = { accounts: [acct('51906090526', false, 'FACES OFICIAL')] };
    const r = await remindersFailingRule.evaluate(ctx('org-1'), NOW);
    expect(r.upserts).toHaveLength(1);
    expect(r.upserts[0]).toMatchObject({ kind: ACCOUNT_UNLINKED });
    expect(r.upserts[0]!.body).toContain('«FACES OFICIAL»');
  });

  it('a chosen account the gateway does not list counts as not linked', async () => {
    h.config = on('51906090526');
    const r = await remindersFailingRule.evaluate(ctx('org-1'), NOW);
    expect(r.upserts.map((u) => u.kind)).toEqual([ACCOUNT_UNLINKED]);
  });

  it('both causes at once: two notices, one per cause', async () => {
    h.failed = 2;
    h.config = on('51906090526');
    const r = await remindersFailingRule.evaluate(ctx('org-1'), NOW);
    expect(r.upserts.map((u) => u.kind).sort()).toEqual([ACCOUNT_UNLINKED, SEND_FAILED]);
  });

  it('reminders off: the gateway is not asked and no unlinked notice is raised', async () => {
    h.config = { ...on('51906090526'), enabled: false };
    const r = await remindersFailingRule.evaluate(ctx('org-1'), NOW);
    expect(h.catalogCalls).toBe(0);
    expect(r.upserts).toEqual([]);
  });

  it('cleared causes resolve their open notices, including an older day', async () => {
    h.existing = [
      { kind: SEND_FAILED, dedupeKey: `${SEND_FAILED}:org-1:2026-12-04` },
      { kind: ACCOUNT_UNLINKED, dedupeKey: `${ACCOUNT_UNLINKED}:org-1:2026-12-05` },
    ];
    const r = await remindersFailingRule.evaluate(ctx('org-1'), NOW);
    expect(r.upserts).toEqual([]);
    expect(r.resolve.sort()).toEqual(h.existing.map((e) => e.dedupeKey).sort());
  });

  it('still failing on a new day: yesterday resolves, today stays open', async () => {
    h.failed = 1;
    h.existing = [{ kind: SEND_FAILED, dedupeKey: `${SEND_FAILED}:org-1:2026-12-04` }];
    const r = await remindersFailingRule.evaluate(ctx('org-1'), NOW);
    expect(r.upserts[0]!.dedupeKey).toBe(`${SEND_FAILED}:org-1:2026-12-05`);
    expect(r.resolve).toEqual([`${SEND_FAILED}:org-1:2026-12-04`]);
  });

  it('the gateway does not answer: an open unlinked notice is neither raised nor resolved', async () => {
    h.catalog = null;
    h.existing = [{ kind: ACCOUNT_UNLINKED, dedupeKey: `${ACCOUNT_UNLINKED}:org-1:2026-12-05` }];
    const r = await remindersFailingRule.evaluate(ctx('org-1'), NOW);
    expect(r.upserts).toEqual([]);
    expect(r.resolve).toEqual([]);
  });
});
