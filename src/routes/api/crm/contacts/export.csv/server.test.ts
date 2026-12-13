import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireOrgCapability: vi.fn(),
  getCoreCtx: vi.fn(),
  ownerFilter: vi.fn(),
  shouldMaskSensitive: vi.fn(),
  hiddenChannelsFor: vi.fn(),
  datasetCtx: vi.fn(),
  getMetaKeys: vi.fn(),
  rankContactsPageCached: vi.fn(),
}));

vi.mock('$server/auth/core-ctx', () => ({ getCoreCtx: mocks.getCoreCtx }));
vi.mock('$server/auth/dataset-ctx', async (importOriginal) => ({
  ...(await importOriginal<typeof import('$server/auth/dataset-ctx')>()),
  datasetCtx: mocks.datasetCtx,
}));
vi.mock('$server/services/whatsapp-switch.service', () => ({
  hiddenChannelsFor: mocks.hiddenChannelsFor,
}));
vi.mock('$server/services/rbac.service', () => ({
  requireOrgCapability: mocks.requireOrgCapability,
  ownerFilter: mocks.ownerFilter,
  shouldMaskSensitive: mocks.shouldMaskSensitive,
}));
vi.mock('$server/services/crm-contacts.service', () => ({
  ROSTER_CAP: 50_000,
  getMetaKeys: mocks.getMetaKeys,
  rankContactsPageCached: mocks.rankContactsPageCached,
}));

import { GET } from './+server';

beforeEach(() => {
  vi.resetAllMocks();
  mocks.getCoreCtx.mockResolvedValue({ tenantId: 'org-1' });
  mocks.ownerFilter.mockResolvedValue(undefined);
  mocks.shouldMaskSensitive.mockResolvedValue(false);
  mocks.hiddenChannelsFor.mockResolvedValue([]);
  mocks.datasetCtx.mockResolvedValue({ tenantId: 'org-1' });
  mocks.getMetaKeys.mockResolvedValue(['dni']);
  mocks.rankContactsPageCached.mockResolvedValue({
    rows: [
      {
        contact_id: 'c1',
        display_name: 'Ana, Maria',
        score: 88,
        stage: 'Active',
        funnel_stage: 'customer',
        dni_verified: true,
        sex: 'F',
        lead_origin: 'organic',
        finance: { revenue: 120, invoices: 2, lastPurchaseAt: '2026-08-20' },
        channels: ['whatsapp', 'telegram'],
        identities: [{ channel: 'whatsapp' }, { channel: 'telegram' }],
        total_msgs: 7,
        inbound_msgs: 5,
        last_contact_at: '2026-08-21',
        custom_fields: { dni: '12345678' },
      },
    ],
    total: 1,
    hasMore: false,
    financeEnabled: true,
  });
});

const call = (search = '') =>
  GET({
    locals: { profile: { id: 'p1' } },
    url: new URL(`https://hub.test/api/crm/contacts/export.csv${search}`),
  } as never);

describe('GET /api/crm/contacts/export.csv', () => {
  it('enforces CRM export capability and exports every filtered row, not the visible page', async () => {
    const response = await call('?columns=name,score,meta:dni&stage=Active');
    const text = await response.text();

    expect(mocks.requireOrgCapability).toHaveBeenCalledWith(expect.anything(), 'crm', 'export');
    expect(mocks.rankContactsPageCached).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ stage: 'Active', limit: 50_000, offset: 0, includeTotal: true }),
    );
    expect(response.headers.get('content-disposition')).toContain('customers-');
    expect(text).toContain('Contact,Score,dni');
    expect(text).toContain('"Ana, Maria",88,12345678');
  });

  it('stops before any data read when CRM export capability is denied', async () => {
    mocks.requireOrgCapability.mockRejectedValueOnce({ status: 403 });
    await expect(call()).rejects.toMatchObject({ status: 403 });
    expect(mocks.getCoreCtx).not.toHaveBeenCalled();
    expect(mocks.rankContactsPageCached).not.toHaveBeenCalled();
  });

  it('passes field masking into the ranked export query', async () => {
    mocks.shouldMaskSensitive.mockResolvedValueOnce(true);
    await call('?columns=name,meta:dni');
    expect(mocks.rankContactsPageCached).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ maskSensitive: true }),
    );
  });

  it('uses visible-channel matching and rankings before encoding counts, phones and Journey', async () => {
    mocks.getMetaKeys.mockResolvedValue(['telefono', '_journey', 'journey_note']);
    const full = await mocks.rankContactsPageCached();
    full.rows[0].custom_fields = {
      telefono: '12025550190',
      _journey: [{ label: 'retained inference' }],
      journey_note: 'independent milestone',
    };
    const url =
      '?channel=whatsapp,telegram&sort=frequency&columns=channels,msgs,inbound,outbound,recent,meta:telefono,meta:_journey,meta:journey_note';
    const read = async () => (await call(url)).text();
    const on = await read();
    expect(on).toContain('retained inference');
    expect(on).toContain('"whatsapp, telegram",7,5,2,2026-08-21,12025550190');

    mocks.hiddenChannelsFor.mockResolvedValueOnce(['whatsapp']);
    mocks.rankContactsPageCached.mockResolvedValueOnce({
      ...full,
      rows: [{ ...full.rows[0], total_msgs: 3, inbound_msgs: 2, last_contact_at: '2026-08-20' }],
    });
    const off = await read();
    expect(mocks.rankContactsPageCached).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        channel: 'telegram',
        hideWhatsAppActivity: true,
        sort: 'frequency',
      }),
    );
    expect(off).toBe(
      'Channels,Messages,Inbound,Outbound,Last contact,telefono,journey_note\r\n' +
        'telegram,3,2,1,2026-08-20,12025550190,independent milestone\r\n',
    );
    expect(await read()).toBe(on);
  });

  it('preserves roster behavior for a stale WhatsApp-only filter and projects default columns', async () => {
    mocks.hiddenChannelsFor.mockResolvedValueOnce(['whatsapp']);
    const text = await (await call('?channel=whatsapp')).text();
    expect(mocks.rankContactsPageCached).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ channel: undefined, hideWhatsAppActivity: true }),
    );
    expect(text).toContain('Contact,Score,Stage,Channels,Last contact');
    expect(text).toContain('"Ana, Maria",88,Active,telegram,2026-08-21');
  });

  it('rejects a direct selection of only the unavailable Journey column', async () => {
    mocks.hiddenChannelsFor.mockResolvedValueOnce(['whatsapp']);
    mocks.getMetaKeys.mockResolvedValueOnce(['_journey']);
    await expect(call('?columns=meta:_journey')).rejects.toMatchObject({ status: 400 });
    expect(mocks.rankContactsPageCached).not.toHaveBeenCalled();
  });

  it('keeps ownership and masking in the ranking scope and omits denied finance columns', async () => {
    mocks.ownerFilter.mockResolvedValueOnce('p1');
    mocks.shouldMaskSensitive.mockResolvedValueOnce(true);
    mocks.datasetCtx.mockResolvedValueOnce({ denied: 'finance', verb: 'view' });
    const scoped = await mocks.rankContactsPageCached();
    scoped.rows[0].custom_fields = { dni: '••••5678' };
    const text = await (await call('?columns=name,meta:dni,revenue,invoices,lastPurchase')).text();
    expect(mocks.rankContactsPageCached).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ ownerId: 'p1', maskSensitive: true, withoutFinance: true }),
    );
    expect(text).toBe('Contact,dni\r\n"Ana, Maria",••••5678\r\n');
  });

  it('rejects unknown-only column selections', async () => {
    await expect(call('?columns=password,secret')).rejects.toMatchObject({ status: 400 });
  });

  it('fails explicitly rather than silently truncating above the export safety limit', async () => {
    mocks.rankContactsPageCached.mockResolvedValueOnce({ rows: [], total: 50_001 });
    await expect(call()).rejects.toMatchObject({ status: 413 });
  });
});
