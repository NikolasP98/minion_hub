import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  buildAccountOrgs,
  buildAccountOwners,
  replaceNestedScalar,
  buildPluginOrgDisabled,
  replaceFlat,
  replaceNested,
  unwrapConfigSnapshot,
  isBaseHashRace,
  isDangerousEmptyWipe,
  ensureGatewayWhatsappAccount,
  reconcileOrgConfig,
} from './org-config-sync.service';
import { gatewayCallToInstance } from '$lib/server/gateway-rpc';
import { getCoreDb } from '$server/db/pg-client';

vi.mock('./gateway.pg.service', () => ({
  GatewayRowMissingError: class extends Error {},
  getDevGatewayCredentialsById: async () => ({ url: 'ws://fixture', token: 'fixture' }),
}));
vi.mock('$lib/server/gateway-rpc', () => ({ gatewayCallToInstance: vi.fn() }));
vi.mock('$server/db/pg-client', () => ({ getCoreDb: vi.fn() }));
const mockGatewayCall = vi.mocked(gatewayCallToInstance);

describe('isDangerousEmptyWipe (org-isolation safety valve)', () => {
  it('blocks an empty DB view from wiping a populated gateway', () => {
    expect(isDangerousEmptyWipe({}, {}, { whatsapp: { a: ['o1'] } }, {})).toBe(true);
    expect(isDangerousEmptyWipe({}, {}, {}, { discord: ['o1'] })).toBe(true);
  });
  it('allows a real empty→empty (gateway already has nothing)', () => {
    expect(isDangerousEmptyWipe({}, {}, {}, {})).toBe(false);
  });
  it('allows a non-empty DB view (normal reconcile)', () => {
    expect(
      isDangerousEmptyWipe({ whatsapp: { a: ['o1'] } }, {}, { whatsapp: { a: ['o2'] } }, {}),
    ).toBe(false);
  });
});

describe('isBaseHashRace (reconcile retry signal)', () => {
  it('matches both gateway baseHash rejections', () => {
    expect(
      isBaseHashRace(new Error('config base hash required; re-run config.get and retry')),
    ).toBe(true);
    expect(
      isBaseHashRace(new Error('config changed since last load; re-run config.get and retry')),
    ).toBe(true);
  });
  it('does NOT match unrelated errors (no false retry)', () => {
    expect(isBaseHashRace(new Error('fetch failed'))).toBe(false);
    expect(isBaseHashRace(new Error('invalid config; fix before patching'))).toBe(false);
    expect(isBaseHashRace(undefined)).toBe(false);
  });
});

describe('unwrapConfigSnapshot (config.get returns {config,hash} wrapper)', () => {
  it('returns the nested .config, not the wrapper (the importGatewayChannels bug)', () => {
    const snapshot = {
      config: { channels: { accountOrgs: { whatsapp: { a: ['o1'] } } } },
      hash: 'h1',
    };
    expect(unwrapConfigSnapshot(snapshot)).toEqual({
      channels: { accountOrgs: { whatsapp: { a: ['o1'] } } },
    });
    // Reading the wrapper directly (the bug) would have been undefined:
    expect((snapshot as { channels?: unknown }).channels).toBeUndefined();
  });

  it('passes through a bare config (no wrapper)', () => {
    expect(unwrapConfigSnapshot({ channels: { accountOrgs: {} } })).toEqual({
      channels: { accountOrgs: {} },
    });
  });

  it('returns {} for null/undefined', () => {
    expect(unwrapConfigSnapshot(null)).toEqual({});
    expect(unwrapConfigSnapshot(undefined)).toEqual({});
  });
});

describe('buildAccountOwners', () => {
  it('emits ONLY user-scoped accounts; org-scoped rows are absent', () => {
    const map = buildAccountOwners([
      // user-scoped: Nikolas's own WhatsApp — follows him across every org
      { type: 'whatsapp', accountId: '+51900000009', ownerProfileId: 'profile-nik' },
      // org-scoped: shared business account — belongs to the org via accountOrgs
      { type: 'whatsapp', accountId: '+51900000001', ownerProfileId: null },
      { type: 'telegram', accountId: 'bot123', ownerProfileId: null },
    ]);
    expect(map).toEqual({ whatsapp: { '+51900000009': 'profile-nik' } });
    // the shared account must NOT be claimed by a person
    expect(map.whatsapp?.['+51900000001']).toBeUndefined();
  });

  it('skips rows with no account key', () => {
    expect(
      buildAccountOwners([{ type: 'whatsapp', accountId: null, ownerProfileId: 'p1' }]),
    ).toEqual({});
  });
});

describe('replaceNestedScalar', () => {
  it('nulls an owner the DB no longer claims (authoritative replace)', () => {
    const patch = replaceNestedScalar(
      { whatsapp: { '+1': 'profile-old', '+2': 'profile-keep' } },
      { whatsapp: { '+2': 'profile-keep' } },
    );
    expect(patch).toEqual({ whatsapp: { '+1': null, '+2': 'profile-keep' } });
  });

  it('nulls a whole channel type gone from the DB', () => {
    expect(replaceNestedScalar({ telegram: { bot: 'p1' } }, {})).toEqual({ telegram: null });
  });
});

describe('buildAccountOrgs', () => {
  it('groups orgIds per (type, accountId)', () => {
    const map = buildAccountOrgs([
      { type: 'whatsapp', accountId: '+51900000001', tenantId: 'org-a' },
      { type: 'whatsapp', accountId: '+51900000001', tenantId: 'org-b' }, // shared account
      { type: 'telegram', accountId: 'bot123', tenantId: 'org-a' },
    ]);
    expect(map).toEqual({
      whatsapp: { '+51900000001': ['org-a', 'org-b'] },
      telegram: { bot123: ['org-a'] },
    });
  });

  it('skips rows with null/empty accountId (legacy, not yet linked)', () => {
    const map = buildAccountOrgs([
      { type: 'whatsapp', accountId: null, tenantId: 'org-a' },
      { type: 'whatsapp', accountId: '', tenantId: 'org-a' },
      { type: 'discord', accountId: 'guild1', tenantId: 'org-a' },
    ]);
    expect(map).toEqual({ discord: { guild1: ['org-a'] } });
  });

  it('dedupes a repeated (type, accountId, org) and sorts orgs deterministically', () => {
    const map = buildAccountOrgs([
      { type: 'whatsapp', accountId: 'x', tenantId: 'org-b' },
      { type: 'whatsapp', accountId: 'x', tenantId: 'org-a' },
      { type: 'whatsapp', accountId: 'x', tenantId: 'org-a' }, // dup
    ]);
    expect(map).toEqual({ whatsapp: { x: ['org-a', 'org-b'] } });
  });

  it('returns {} for no rows', () => {
    expect(buildAccountOrgs([])).toEqual({});
  });
});

describe('buildPluginOrgDisabled', () => {
  it('lists only orgs with disabled=true, keyed by pluginId', () => {
    const map = buildPluginOrgDisabled([
      { pluginId: 'discord', orgId: 'org-a', disabled: true },
      { pluginId: 'discord', orgId: 'org-b', disabled: false }, // re-enabled → excluded
      { pluginId: 'slack', orgId: 'org-a', disabled: true },
    ]);
    expect(map).toEqual({ discord: ['org-a'], slack: ['org-a'] });
  });

  it('omits plugins with no disabling org (no empty arrays)', () => {
    const map = buildPluginOrgDisabled([{ pluginId: 'discord', orgId: 'org-a', disabled: false }]);
    expect(map).toEqual({});
  });

  it('sorts orgs deterministically', () => {
    const map = buildPluginOrgDisabled([
      { pluginId: 'p', orgId: 'org-z', disabled: true },
      { pluginId: 'p', orgId: 'org-a', disabled: true },
    ]);
    expect(map).toEqual({ p: ['org-a', 'org-z'] });
  });
});

describe('ensureGatewayWhatsappAccount (additive registration on pair)', () => {
  beforeEach(() => mockGatewayCall.mockReset());

  function withSnapshot(accounts: Record<string, unknown>) {
    mockGatewayCall.mockImplementation(async (_url, _token, method) => {
      if (method === 'config.get')
        return { config: { channels: { whatsapp: { accounts } } }, hash: 'h1' };
      return undefined; // config.patch
    });
  }

  it('creates a missing account additively (name only → gateway defaults dmPolicy)', async () => {
    withSnapshot({ '+51906090526': { name: 'OFFICIAL' } });
    await ensureGatewayWhatsappAccount('gw', '+51992376833', 'FACES DEV');

    const patch = mockGatewayCall.mock.calls.find((c) => c[2] === 'config.patch');
    expect(patch).toBeTruthy();
    expect(JSON.parse((patch![3] as { raw: string }).raw)).toEqual({
      channels: { whatsapp: { accounts: { '+51992376833': { name: 'FACES DEV' } } } },
    });
    expect((patch![3] as { baseHash: string }).baseHash).toBe('h1');
  });

  it('is a no-op when the account already exists (never overwrites prod settings)', async () => {
    withSnapshot({ '+51992376833': { name: 'DEV', dmPolicy: 'open', allowFrom: ['*'] } });
    await ensureGatewayWhatsappAccount('gw', '+51992376833', 'whatever');

    expect(mockGatewayCall.mock.calls.some((c) => c[2] === 'config.patch')).toBe(false);
  });

  it('skips an empty accountId without calling the gateway', async () => {
    await ensureGatewayWhatsappAccount('gw', '   ', 'x');
    expect(mockGatewayCall).not.toHaveBeenCalled();
  });
});

describe('reconcileOrgConfig (Phase-4 ORG_CONFIG_PUSH flag)', () => {
  beforeEach(() => {
    mockGatewayCall.mockReset();
    vi.mocked(getCoreDb).mockReturnValue({
      select: () => ({ from: () => ({ where: () => Promise.resolve([]) }) }),
    } as never);
    delete process.env.ORG_CONFIG_PUSH;
  });

  it('ORG_CONFIG_PUSH=off skips config.patch (and config.get) entirely', async () => {
    process.env.ORG_CONFIG_PUSH = 'off';
    const result = await reconcileOrgConfig('gw');
    expect(mockGatewayCall).not.toHaveBeenCalled();
    expect(result).toEqual({ accountOrgs: {}, accountOwners: {}, orgDisabled: {} });
  });

  it('unset (default) still pushes via config.patch — zero behavior change', async () => {
    mockGatewayCall.mockImplementation(async (_url, _token, method) =>
      method === 'config.get' ? { config: {}, hash: 'h1' } : undefined,
    );
    await reconcileOrgConfig('gw');
    expect(mockGatewayCall.mock.calls.some((c) => c[2] === 'config.patch')).toBe(true);
  });
});

describe('replaceFlat (authoritative replace under merge-patch)', () => {
  it('nulls keys present on gateway but absent in DB (the isolation-leak fix)', () => {
    // gateway still disables plugin `p` for org-a; DB no longer does → must clear.
    const patch = replaceFlat({ p: ['org-a'], q: ['org-b'] }, { q: ['org-b'] });
    expect(patch).toEqual({ q: ['org-b'], p: null });
  });

  it('keeps/overwrites DB keys and nulls nothing when gateway is empty (fresh redeploy)', () => {
    expect(replaceFlat({}, { p: ['org-a'] })).toEqual({ p: ['org-a'] });
  });

  it('empties the map: every gateway key becomes null', () => {
    expect(replaceFlat({ p: ['org-a'], q: ['org-b'] }, {})).toEqual({ p: null, q: null });
  });
});

describe('replaceNested (accountOrgs type→account→orgs)', () => {
  it('nulls a whole channel type the DB dropped', () => {
    const patch = replaceNested(
      { whatsapp: { a: ['o1'] }, telegram: { b: ['o2'] } },
      { whatsapp: { a: ['o1'] } },
    );
    expect(patch).toEqual({ whatsapp: { a: ['o1'] }, telegram: null });
  });

  it('nulls a single account removed within a kept type', () => {
    const patch = replaceNested(
      { whatsapp: { a: ['o1'], b: ['o2'] } },
      { whatsapp: { a: ['o1'] } },
    );
    expect(patch).toEqual({ whatsapp: { a: ['o1'], b: null } });
  });

  it('adds new types/accounts (fresh gateway)', () => {
    expect(replaceNested({}, { telegram: { x: ['o9'] } })).toEqual({ telegram: { x: ['o9'] } });
  });
});
