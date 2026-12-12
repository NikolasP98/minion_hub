import { describe, it, expect, vi, beforeEach } from 'vitest';
import { configureCache, MemoryBackend } from '@minion-stack/cache';

type Row = {
  accountId: string | null;
  label: string | null;
  replies: string | null;
  ownerProfileId: string | null;
};
const h = vi.hoisted(() => ({ rows: [] as Row[] }));
const tx = { select: () => ({ from: () => ({ where: async () => h.rows }) }) };
vi.mock('$server/db/with-org-core', () => ({
  withOrgCore: (_s: unknown, fn: (t: typeof tx) => unknown) => fn(tx),
}));
vi.mock('./whatsapp-dev-copy.service', () => ({
  isDevCopySlot: (id: unknown) => typeof id === 'string' && id.startsWith('dev-copy-'),
}));

import { maskAccountId, usableWhatsAppAccounts } from './crm-channels.service';

const ORG = 'org-1';
const OWNER = 'profile-owner';
const OTHER = 'profile-other';
const ctx = (profileId: string) => ({ db: {} as never, tenantId: ORG, profileId });

type Snap = { accountId: string; name?: string; enabled?: boolean; linked?: boolean };
function gateway(list: Snap[], opts: { fail?: boolean } = {}) {
  const call = vi.fn(async (method: string) => {
    if (opts.fail) throw new Error('gateway RPC timeout');
    expect(method).toBe('channels.status');
    return {
      channelAccounts: {
        whatsapp: list.map((a) => ({ ...a, orgIds: [ORG] })),
        telegram: [{ accountId: 'tg-1', orgIds: [ORG] }],
      },
    };
  });
  return { gatewayId: 'gw-1', serverId: 'srv-1', call: call as never, spy: call };
}

beforeEach(() => {
  configureCache({ namespace: `t-${Math.random()}`, backend: new MemoryBackend() });
  h.rows = [];
});

describe('maskAccountId (FR-04)', () => {
  it('keeps the last three digits', () => {
    expect(maskAccountId('51900000663')).toBe('…663');
  });
  it('has no mask for an ID with fewer than three digits', () => {
    expect(maskAccountId('default')).toBe('');
    expect(maskAccountId('a1')).toBe('');
  });
});

describe('usableWhatsAppAccounts (spec 168 FR-03)', () => {
  it('SC-03a: a personal account is listed only for its owner', async () => {
    h.rows = [{ accountId: '51900000663', label: 'Niko', replies: 'none', ownerProfileId: OWNER }];
    const gw = gateway([{ accountId: '51900000663', linked: true }, { accountId: '51900000111' }]);
    const mine = await usableWhatsAppAccounts(ctx(OWNER), gw);
    expect(mine.accounts.map((a) => a.accountId)).toEqual(['51900000663', '51900000111']);
    expect(mine.accounts[0]).toMatchObject({
      label: 'Niko',
      masked: '…663',
      personal: true,
      receiveOnly: true,
      sendable: true,
    });
    const theirs = await usableWhatsAppAccounts(ctx(OTHER), gw);
    expect(theirs.accounts.map((a) => a.accountId)).toEqual(['51900000111']);
    expect(theirs.accounts[0]).toMatchObject({ personal: false, label: 'WhatsApp' });
  });

  it('SC-03b: a dev-copy slot never appears, and other channels are dropped', async () => {
    const gw = gateway([
      { accountId: 'dev-copy-x' },
      { accountId: '51900000222', name: 'Front desk' },
    ]);
    const res = await usableWhatsAppAccounts(ctx(OWNER), gw);
    expect(res.accounts.map((a) => a.accountId)).toEqual(['51900000222']);
    expect(res.accounts[0].label).toBe('Front desk');
  });

  it('joins on the exact ID first, then on 8 to 15 digits only', async () => {
    h.rows = [
      { accountId: '+51 900 000 333', label: 'By digits', replies: 'bound', ownerProfileId: OTHER },
      { accountId: 'default1', label: 'Exact', replies: 'none', ownerProfileId: null },
      { accountId: '1', label: 'Short', replies: 'none', ownerProfileId: OTHER },
    ];
    const gw = gateway([
      { accountId: '51900000333' },
      { accountId: 'default1' },
      { accountId: 'x1' },
    ]);
    const res = await usableWhatsAppAccounts(ctx(OWNER), gw);
    // …333 matched the other member's personal row by digits, so it is hidden.
    expect(res.accounts.map((a) => a.accountId)).toEqual(['default1', 'x1']);
    expect(res.accounts[0]).toMatchObject({ label: 'Exact', receiveOnly: true, masked: '' });
    // `x1` has one digit: no digit join to the short personal row.
    expect(res.accounts[1]).toMatchObject({ personal: false, label: 'WhatsApp' });
  });

  it('is not sendable when disabled or not linked', async () => {
    const gw = gateway([
      { accountId: '51900000444', linked: false },
      { accountId: '51900000555', enabled: false },
    ]);
    const res = await usableWhatsAppAccounts(ctx(OWNER), gw);
    expect(res.accounts.map((a) => [a.linked, a.sendable])).toEqual([
      [false, false],
      [null, false],
    ]);
  });

  it('SC-03c: a catalog failure falls back to the channels rows, none sendable, uncached', async () => {
    h.rows = [
      { accountId: '51900000663', label: 'Niko', replies: 'none', ownerProfileId: OWNER },
      { accountId: '51900000777', label: null, replies: 'bound', ownerProfileId: null },
    ];
    const gw = gateway([], { fail: true });
    const a = await usableWhatsAppAccounts(ctx(OTHER), gw);
    expect(a.catalog).toBe('unavailable');
    expect(a.accounts).toEqual([
      {
        accountId: '51900000777',
        label: 'WhatsApp',
        masked: '…777',
        personal: false,
        receiveOnly: false,
        linked: null,
        sendable: false,
      },
    ]);
    await usableWhatsAppAccounts(ctx(OTHER), gw);
    expect(gw.spy).toHaveBeenCalledTimes(2);
  });

  it('SC-03d: two reads within 30 s make one channels.status call', async () => {
    const gw = gateway([{ accountId: '51900000888' }]);
    await usableWhatsAppAccounts(ctx(OWNER), gw);
    const second = await usableWhatsAppAccounts(ctx(OWNER), gw);
    expect(gw.spy).toHaveBeenCalledTimes(1);
    expect(second.accounts).toHaveLength(1);
  });

  it('caches per profile, so the owner rule cannot leak through the cache', async () => {
    h.rows = [{ accountId: '51900000663', label: 'Niko', replies: 'none', ownerProfileId: OWNER }];
    const gw = gateway([{ accountId: '51900000663' }]);
    expect((await usableWhatsAppAccounts(ctx(OWNER), gw)).accounts).toHaveLength(1);
    expect((await usableWhatsAppAccounts(ctx(OTHER), gw)).accounts).toHaveLength(0);
  });

  it('M1: live refreshes and a pending-send poll inside 30 s make one channels.status call', async () => {
    h.rows = [{ accountId: '51900000888', label: 'Front', replies: 'bound', ownerProfileId: null }];
    const gw = gateway([{ accountId: '51900000888', enabled: true, linked: true }]);
    // 6 live refreshes (list + thread each) and 10 polls at 3 s while a bubble is pending.
    for (let i = 0; i < 22; i++) await usableWhatsAppAccounts(ctx(OWNER), gw);
    expect(gw.spy).toHaveBeenCalledTimes(1);
  });

  it('M1: inside the 30 s TTL a cache hit makes no gateway call, so a gateway that now fails is not asked', async () => {
    const accounts = [{ accountId: '51900000888', enabled: true, linked: true }];
    const call = vi.fn(async () => ({
      channelAccounts: { whatsapp: accounts.map((a) => ({ ...a, orgIds: [ORG] })) },
    }));
    const gw = { gatewayId: 'gw-1', serverId: 'srv-1', call: call as never };
    const first = await usableWhatsAppAccounts(ctx(OWNER), gw);
    call.mockRejectedValue(new Error('gateway RPC timeout'));
    const during = await usableWhatsAppAccounts(ctx(OWNER), gw);
    expect(during).toEqual(first);
    expect(during.accounts[0]).toMatchObject({ accountId: '51900000888', sendable: true });
    expect(call).toHaveBeenCalledTimes(1);
  });
});
