import { beforeEach, expect, it, vi } from 'vitest';

const f = vi.hoisted(() => ({
  scope: vi.fn(),
  add: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
  door: vi.fn(),
  updateDoor: vi.fn(),
  activity: vi.fn(),
  setFollowUp: vi.fn(),
  catalog: vi.fn(),
  switches: vi.fn(),
  identities: vi.fn(),
  stats: vi.fn(),
}));
const org = { tenantId: 'synthetic-org' };
vi.mock('$server/auth/core-ctx', () => ({ getCoreCtx: async () => org }));
vi.mock('$server/auth/tenant-ctx', () => ({ getTenantCtx: async () => org }));
vi.mock('$server/auth/dataset-ctx', () => ({ datasetCtx: async () => org, isDenied: () => false }));
vi.mock('$server/services/rbac.service', () => ({
  requireOrgCapability: vi.fn(),
  shouldMaskSensitive: async () => true,
  ownerFilter: vi.fn(),
}));
vi.mock('$server/services/plugin-org.service', async (original) => ({
  ...(await original<typeof import('$server/services/plugin-org.service')>()),
  resolveOrgPluginState: f.switches,
}));
vi.mock('$lib/server/gateway-rpc', () => ({ resolveOrgGatewayRpc: f.catalog }));
vi.mock('$server/services/crm-contacts.service', () => ({
  getAccountScope: f.scope,
  addCrmAccount: f.add,
  updateCrmAccount: f.update,
  removeCrmAccount: f.remove,
  listTags: async () => [],
}));
vi.mock('$server/services/crm-cleanup.service', () => ({
  scanStandardizationCached: async () => [],
  findDuplicatesCached: async () => [],
  findBlanksCached: async () => [],
}));
vi.mock('$server/services/doors.service', () => ({
  DOOR_SLUG_RE: /^synthetic/,
  getDoor: f.door,
  updateDoor: f.updateDoor,
}));
vi.mock('$server/services/doors-followup.service', async (original) => ({
  ...(await original<typeof import('$server/services/doors-followup.service')>()),
  getFollowUpActivity: f.activity,
  setFollowUp: f.setFollowUp,
}));
vi.mock('$server/services/channel-identity.service', () => ({
  listChannelIdentitiesForPicker: f.identities,
}));
vi.mock('$server/services/messages.service', () => ({ getMessageIngestStats: f.stats }));

import * as accounts from './crm/accounts/+server';
import * as doorDetail from './crm/doors/[id]/+server';
import * as followUp from './crm/doors/[id]/follow-up/+server';
import { GET as identities } from './channels/identities/+server';
import { GET as stats } from './messages/stats/+server';
import { load as crmSettings } from '../(app)/crm/settings/+page.server';
import { load as doorPage } from '../(app)/crm/doors/[id]/+page.server';

const id = '00000000-0000-4000-8000-100000000001';
const wa = { channel: 'whatsapp', accountId: 'synthetic-wa' };
const tg = { channel: 'telegram', accountId: 'synthetic-tg' };
const config = {
  enabled: true,
  delayMinutes: 30,
  accountId: wa.accountId,
  template: 'Synthetic message',
};
const door = { id, title: 'Synthetic door', kind: 'form', active: true, followUp: config };

function event(method = 'GET', body?: object, query = '') {
  const url = new URL('http://127.0.0.1/fixture' + query);
  return {
    locals: { tenantCtx: org },
    params: { id },
    url,
    depends: vi.fn(),
    request: new Request(url, { method, body: body && JSON.stringify(body) }),
  } as never;
}

beforeEach(() => {
  vi.clearAllMocks();
  f.scope.mockResolvedValue({ added: [wa, tg], available: [wa, tg], legacy: false });
  f.switches.mockResolvedValue({ target: { gatewayId: 'synthetic-gateway' }, off: ['whatsapp'] });
  f.catalog.mockResolvedValue({ gatewayId: 'synthetic-gateway', call: async () => ({}) });
  f.identities.mockResolvedValue([
    { ...wa, id: 'wa', channelUserId: 'synthetic-wa' },
    { ...tg, id: 'tg', channelUserId: 'synthetic-tg' },
  ]);
  f.door.mockResolvedValue(door);
  f.updateDoor.mockResolvedValue({ ...door, title: 'Synthetic rename' });
  f.activity.mockResolvedValue({
    counts: { sent: 1 },
    rows: [{ id: 'synthetic-row', recipient: '+12025550111' }],
  });
  f.setFollowUp.mockResolvedValue({ ...config, enabled: false });
  f.stats.mockResolvedValue({ persisted: 1, latestPersistedAt: 1000 });
});

it('T033 W0-6 projects the same account scope after reads and allowed writes', async () => {
  const expected = { added: [tg], available: [tg], legacy: false };
  for (const [handler, input] of [
    [accounts.GET, event()],
    [accounts.POST, event('POST', tg)],
    [accounts.PATCH, event('PATCH', { ...wa, paused: true })],
    [accounts.PATCH, event('PATCH', { ...wa, label: 'Synthetic rename' })],
    [accounts.DELETE, event('DELETE', undefined, '?channel=whatsapp&accountId=synthetic-wa')],
  ] as const) {
    expect((await (await handler(input)).json()).scope).toEqual(expected);
  }
  const page = await crmSettings(event());
  if (!page) throw new Error('Expected CRM Settings page data');
  expect(await (page.crm as { scope: Promise<unknown> }).scope).toEqual(expected);
});

it('T015 refuses account add and resume without writing while Off', async () => {
  for (const response of [
    await accounts.POST(event('POST', wa)),
    await accounts.PATCH(event('PATCH', { ...wa, paused: false })),
  ]) {
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ code: 'plugin_disabled' });
  }
  expect(f.add).not.toHaveBeenCalled();
  expect(f.update).not.toHaveBeenCalled();
});

it('T033 drops linked Off identities from the flow picker', async () => {
  const data = await (await identities(event())).json();
  expect(data.identities.map((i: { id: string }) => i.id)).toEqual(['tg']);
});

it('T033 retains the authorized ingest counts without consulting the plugin switch', async () => {
  const response = await stats(event('GET', undefined, '?channel=whatsapp&accountId=synthetic-wa'));
  expect(await response.json()).toEqual({ persisted: 1, latestPersistedAt: 1000 });
  expect(f.stats).toHaveBeenCalledWith(org.tenantId, {
    accountId: 'synthetic-wa',
    channel: 'whatsapp',
    since: undefined,
  });
  expect(f.switches).not.toHaveBeenCalled();
});

it('T033 W0-6 projects equivalent door loads and preserves authorized masked activity', async () => {
  const status = { enabled: true, stillSends: true };
  for (const response of [
    await (await doorDetail.GET(event())).json(),
    await (await doorDetail.PATCH(event('PATCH', { title: 'Synthetic rename' }))).json(),
    (await doorPage(event()))?.crm,
  ]) {
    expect(response).toMatchObject({ door: { id, followUp: null, pluginOffFollowUp: status } });
  }
  const data = await (await followUp.GET(event())).json();
  expect(data).toMatchObject({
    followUp: null,
    accounts: [],
    pluginOffFollowUp: status,
    counts: { sent: 1 },
    rows: [{ id: 'synthetic-row' }],
  });
  expect(data.rows[0].recipient).not.toContain('202555');
  expect(f.catalog).not.toHaveBeenCalled();
});

it('W0-6 stops a stored follow-up without an account and keeps its response projected', async () => {
  const res = await followUp.PUT(event('PUT', { enabled: false }));
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({
    followUp: null,
    pluginOffFollowUp: { enabled: false, stillSends: false },
  });
  expect(f.setFollowUp).toHaveBeenCalledWith(org, id, { ...config, enabled: false });
  expect(f.catalog).not.toHaveBeenCalled();
});
