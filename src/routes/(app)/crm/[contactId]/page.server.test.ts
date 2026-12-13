import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

// Mock every service the loader fans out to, before importing the module.
const mocks = vi.hoisted(() => ({
  getCoreCtx: vi.fn(),
  ownerFilter: vi.fn(),
  shouldMaskSensitive: vi.fn(),
  getContact: vi.fn(),
  listBookings: vi.fn(),
  listGuardians: vi.fn(),
  listAdultGuardianCandidates: vi.fn(),
  freshCapabilities: vi.fn(),
  execute: vi.fn(),
  transaction: vi.fn(),
  readOffers: vi.fn(),
  timeline: vi.fn(async (..._args: unknown[]): Promise<unknown[]> => []),
  hiddenChannels: vi.fn(async (): Promise<string[]> => []),
}));
vi.mock('$server/services/whatsapp-switch.service', () => ({
  hiddenChannelsFor: () => mocks.hiddenChannels(),
}));

vi.mock('$server/auth/dataset-ctx', () => ({
  datasetCtx: (l: unknown) => mocks.getCoreCtx(l),
  isDenied: (v: unknown) => !!v && typeof v === 'object' && 'denied' in v,
  viewableModules: async () => new Set(['scheduling', 'stock', 'finance', 'sales', 'support']),
}));
vi.mock('$server/services/rbac.service', () => ({
  ownerFilter: (l: unknown, m: unknown) => mocks.ownerFilter(l, m),
  shouldMaskSensitive: (l: unknown, m: unknown) => mocks.shouldMaskSensitive(l, m),
  resolveFreshCapabilitiesReadOnlyInTransaction: mocks.freshCapabilities,
}));
vi.mock('$server/db/pg-client', () => ({
  getOrgTransactionDb: () => ({ transaction: mocks.transaction }),
}));
vi.mock('$server/db/with-org-core', () => ({ applyOrgTxScope: vi.fn() }));
vi.mock('$server/services/pos-next-offers.service', () => ({
  readPosNextOffers: mocks.readOffers,
}));
vi.mock('$server/services/crm-contacts.service', () => ({
  getContact: (...args: unknown[]) => mocks.getContact(...args),
  getContactTimeline: (...args: unknown[]) => mocks.timeline(...args),
  getContactTags: vi.fn(async () => []),
  listTags: vi.fn(async () => []),
  rankContacts: vi.fn(async () => []),
}));
vi.mock('$server/services/crm-scoring', () => ({ evaluateTagRule: vi.fn(() => false) }));
vi.mock('$server/services/crm-finance.service', () => ({
  contactFinanceSummary: vi.fn(async () => null),
  contactCashflow: vi.fn(async () => null),
}));
vi.mock('$server/services/connections.service', () => ({
  contactConnections: vi.fn(async () => []),
}));
vi.mock('$server/services/crm-journey.service', () => ({ contactJourney: vi.fn(async () => []) }));
// The Overview card's custom-property bundle (slice 2 Bundle F) reads through a
// transaction the fixture db does not model — stub it like the other fan-outs.
vi.mock('$server/services/custom-property-bundle.service', () => ({
  loadCustomPropertyBundle: vi.fn(async () => ({
    definitions: [],
    values: {},
    recordAccess: {},
    canManage: false,
    canEdit: false,
  })),
}));
vi.mock('$server/services/scheduling-bookings.service', () => ({
  listBookings: (...args: unknown[]) => mocks.listBookings(...args),
}));
vi.mock('$server/services/crm-guardians.service', () => ({
  listGuardians: (...args: unknown[]) => mocks.listGuardians(...args),
  listAdultGuardianCandidates: (...args: unknown[]) => mocks.listAdultGuardianCandidates(...args),
}));

const { load } = await import('./+page.server');

const CTX = { db: {}, tenantId: 'org-1' };
const CONTACT_ID = '11111111-1111-1111-1111-111111111111';
const PROFILE_ID = '22222222-2222-4222-8222-222222222222';

function event(locals: App.Locals = {}) {
  return {
    locals,
    params: { contactId: CONTACT_ID },
    depends: vi.fn(),
    parent: vi.fn(async () => ({ activeOrgKind: 'business' })),
  } as never;
}

describe('crm contact detail loader — bookings fan-out (S10)', () => {
  beforeEach(() => {
    mocks.getCoreCtx.mockResolvedValue(CTX);
    mocks.ownerFilter.mockResolvedValue(null);
    // 'scheduling' → masked, everything else unmasked (distinguishes the two
    // shouldMaskSensitive() calls the loader now makes).
    mocks.shouldMaskSensitive.mockImplementation(
      async (_l: unknown, m: string) => m === 'scheduling',
    );
    mocks.getContact.mockResolvedValue({
      contact: { id: CONTACT_ID, displayName: 'Ana', customFields: {}, source: 'manual' },
      identities: [],
      stats: {},
      party: null,
    });
    mocks.listGuardians.mockResolvedValue([]);
    mocks.listAdultGuardianCandidates.mockResolvedValue([]);
    mocks.listBookings.mockReset().mockResolvedValue([]);
  });

  it('passes crmContactId + scheduling PII masking to listBookings and returns its rows', async () => {
    const row = { id: 'bk-1', title: 'Consulta', startTime: new Date(), status: 'accepted' };
    mocks.listBookings.mockResolvedValueOnce([row]);

    const data = ((await load(event())) as { crm: Record<string, unknown> }).crm;

    expect(mocks.listBookings).toHaveBeenCalledWith(
      CTX,
      expect.objectContaining({ crmContactId: CONTACT_ID, limit: 20, maskAttendeePii: true }),
    );
    expect(data.bookings).toEqual([row]);
  });

  it('degrades to an empty list when scheduling is disabled/absent for the org', async () => {
    mocks.listBookings.mockRejectedValueOnce(new Error('relation "sched_bookings" missing'));

    const data = ((await load(event())) as { crm: Record<string, unknown> }).crm;

    expect(data.bookings).toEqual([]);
  });

  it('with WhatsApp switched off asks the timeline SQL to leave it out and drops its identity, keeping the phone (spec 168 owner rule)', async () => {
    mocks.getContact.mockResolvedValueOnce({
      contact: { id: CONTACT_ID, displayName: 'Ana', customFields: {}, source: 'manual' },
      identities: [
        { id: 'i-wa', channel: 'whatsapp', externalId: '51900000001', handle: null },
        { id: 'i-tg', channel: 'telegram', externalId: 'tg-1', handle: null },
      ],
      stats: {},
      party: null,
    });
    mocks.timeline.mockResolvedValueOnce([{ kind: 'message', channel: 'telegram', id: 'm-tg' }]);
    mocks.hiddenChannels.mockResolvedValueOnce(['whatsapp']);
    const data = ((await load(event())) as { crm: Record<string, unknown> }).crm;
    expect(mocks.timeline).toHaveBeenLastCalledWith(CTX, CONTACT_ID, 200, ['whatsapp']);
    expect((data.identities as Array<{ id: string }>).map((i) => i.id)).toEqual(['i-tg']);
    expect(data.phoneIdentity).toEqual({ externalId: '51900000001', handle: null });
    expect(data.hiddenChannels).toEqual(['whatsapp']);
  });

  it('with WhatsApp on keeps every identity and excludes nothing', async () => {
    mocks.getContact.mockResolvedValueOnce({
      contact: { id: CONTACT_ID, displayName: 'Ana', customFields: {}, source: 'manual' },
      identities: [{ id: 'i-wa', channel: 'whatsapp', externalId: '51900000001', handle: null }],
      stats: {},
      party: null,
    });
    const data = ((await load(event())) as { crm: Record<string, unknown> }).crm;
    expect(mocks.timeline).toHaveBeenLastCalledWith(CTX, CONTACT_ID, 200, []);
    expect((data.identities as Array<{ id: string }>).map((i) => i.id)).toEqual(['i-wa']);
    expect(data.phoneIdentity).toBeNull();
  });
});

describe('crm contact detail loader — POS slot occupancy', () => {
  const ctx = { ...CTX, profileId: PROFILE_ID };
  const member: App.Locals = {
    user: {
      id: PROFILE_ID,
      supabaseId: PROFILE_ID,
      email: 'fixture@invalid',
      displayName: null,
      role: 'user',
    },
    tenantCtx: { tenantId: ctx.tenantId, db: {} as NonNullable<App.Locals['tenantCtx']>['db'] },
    orgKind: 'business',
  };
  const contact = {
    id: CONTACT_ID,
    displayName: 'Fixture contact',
    customFields: {},
    source: 'manual',
  };
  const offersVisible = async (locals = member) => {
    const data = await load(event(locals));
    if (!data) throw new Error('Expected a CRM loader response');
    return data.crm;
  };
  const grants = (denied?: string, ownerScoped = false) => ({
    capabilities: { can: (module: string) => module !== denied, ownerScoped: () => ownerScoped },
  });

  beforeEach(() => {
    mocks.getCoreCtx.mockResolvedValue(ctx);
    mocks.ownerFilter.mockResolvedValue(undefined);
    mocks.getContact.mockResolvedValue({ contact, identities: [], stats: {}, party: null });
    mocks.shouldMaskSensitive.mockResolvedValue(false);
    mocks.listBookings.mockResolvedValue([]);
    mocks.listGuardians.mockResolvedValue([]);
    mocks.freshCapabilities.mockResolvedValue(grants());
    mocks.transaction.mockReset().mockImplementation((read) => read({ execute: mocks.execute }));
    mocks.execute
      .mockReset()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ app: 'clinic' }])
      .mockResolvedValueOnce([{ id: CONTACT_ID, partyId: 'fixture-party' }]);
    mocks.readOffers.mockClear();
  });

  it('serializes one occupancy boolean and never reads or serializes offers in SSR', async () => {
    const crm = await offersVisible();
    expect(crm).toMatchObject({ contact, canShowOffers: true });
    expect(crm).not.toHaveProperty('bought');
    expect(JSON.stringify(crm)).not.toContain('fixture-party');
    expect(mocks.readOffers).not.toHaveBeenCalled();
  });

  it.each([
    [undefined, false],
    ['off', false],
    ['on', true],
  ])(
    'selects the mount from HUB_MODULE_SLOTS_PILOT=%s without altering occupancy',
    async (flag, useOffersSlot) => {
      vi.stubEnv('HUB_MODULE_SLOTS_PILOT', flag);
      try {
        expect(await offersVisible()).toMatchObject({ canShowOffers: true, useOffersSlot });
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it.each(['crm', 'pos'])(
    'omits occupancy on missing fresh %s view without failing CRM',
    async (denied) => {
      mocks.freshCapabilities.mockResolvedValue(grants(denied));
      expect(await offersVisible()).toMatchObject({ contact, canShowOffers: false });
      expect(mocks.execute).toHaveBeenCalledTimes(2);
    },
  );

  it('keeps the slot empty when a cached CRM owner check admits the page but fresh scope denies the contact', async () => {
    mocks.freshCapabilities.mockResolvedValue(grants(undefined, true));
    mocks.execute.mockReset().mockResolvedValue([]);
    expect(await offersVisible()).toMatchObject({ contact, canShowOffers: false });
    const query = new PgDialect().sqlToQuery(mocks.execute.mock.calls[2][0] as SQL);
    expect(query.sql).toContain('and owner_id =');
    expect(query.params).toContain(PROFILE_ID);
    expect(mocks.getContact).toHaveBeenCalledWith(ctx, CONTACT_ID, undefined, false);
  });

  it('omits occupancy when Clinic is missing or the org is personal', async () => {
    mocks.execute
      .mockReset()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ app: 'extras' }]);
    expect(await offersVisible()).toMatchObject({ contact, canShowOffers: false });
    mocks.transaction.mockClear();
    expect(await offersVisible({ ...member, orgKind: 'personal' })).toMatchObject({
      contact,
      canShowOffers: false,
    });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('returns the contact with no occupancy if the optional authority lookup fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mocks.execute.mockReset().mockRejectedValueOnce(new Error('fixture database failure'));
    try {
      expect(await offersVisible()).toMatchObject({ contact, canShowOffers: false });
      expect(warn).toHaveBeenCalledWith('[crm-contact] POS offers authority unavailable');
    } finally {
      warn.mockRestore();
    }
  });
});

describe('crm contact detail loader — guardian candidates load on demand', () => {
  beforeEach(() => {
    mocks.getCoreCtx.mockResolvedValue(CTX);
    mocks.ownerFilter.mockResolvedValue(null);
    mocks.shouldMaskSensitive.mockResolvedValue(true);
    mocks.getContact.mockResolvedValue({
      contact: { id: CONTACT_ID, displayName: 'Ana', customFields: {}, source: 'manual' },
      identities: [],
      stats: {},
      party: null,
    });
    mocks.listGuardians.mockResolvedValue([]);
    mocks.listAdultGuardianCandidates
      .mockReset()
      .mockResolvedValue([{ id: 'adult-1', displayName: 'Rosa', dob: '1980-04-12' }]);
    mocks.listBookings.mockReset().mockResolvedValue([]);
  });

  it('sends no adult contacts or birth dates with the page', async () => {
    const data = ((await load(event())) as { crm: Record<string, unknown> }).crm;
    expect(data).not.toHaveProperty('guardianCandidates');
    expect(mocks.listAdultGuardianCandidates).not.toHaveBeenCalled();
    expect(JSON.stringify(data)).not.toContain('1980-04-12');
  });
});
