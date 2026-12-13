import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  enabled: vi.fn(),
  scope: vi.fn(),
  add: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
}));

vi.mock('$server/auth/core-ctx', () => ({ getCoreCtx: async () => ({ tenantId: 'org-a' }) }));
vi.mock('$server/services/whatsapp-switch.service', () => ({
  whatsAppEnabledForCtx: mocks.enabled,
}));
vi.mock('$server/services/crm-channels.service', () => ({ getAccountScopeLive: mocks.scope }));
vi.mock('$server/services/crm-contacts.service', () => ({
  addCrmAccount: mocks.add,
  updateCrmAccount: mocks.update,
  removeCrmAccount: mocks.remove,
}));

import { GET, POST, PATCH, DELETE } from './+server';

const url = 'http://localhost/api/crm/accounts';
function event(method: string, channel: string) {
  const body = JSON.stringify({ channel, accountId: 'front-desk' });
  const query = new URLSearchParams({ channel, accountId: 'front-desk' });
  return {
    locals: {},
    url: new URL(`${url}?${query}`),
    request: new Request(url, {
      method,
      headers: { 'content-type': 'application/json' },
      body: method === 'GET' || method === 'DELETE' ? undefined : body,
    }),
  } as Parameters<typeof GET>[0];
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.enabled.mockResolvedValue(false);
  mocks.scope.mockResolvedValue({ added: [], available: [], legacy: false });
});

describe('CRM account scope when WhatsApp is Off', () => {
  it.each([
    ['POST', POST],
    ['PATCH', PATCH],
    ['DELETE', DELETE],
  ] as const)('refuses %s before mutating a WhatsApp account', async (method, handle) => {
    await expect(handle(event(method, ' whatsapp '))).rejects.toMatchObject({ status: 404 });
    expect(mocks.add).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it('uses the same filtered scope for an ordinary read and a Telegram mutation', async () => {
    expect((await GET(event('GET', ''))).status).toBe(200);
    expect((await POST(event('POST', 'telegram'))).status).toBe(201);
    expect(mocks.add).toHaveBeenCalledWith({ tenantId: 'org-a' }, 'telegram', 'front-desk');
    expect(mocks.scope.mock.calls).toEqual([
      [{ tenantId: 'org-a' }, ['whatsapp']],
      [{ tenantId: 'org-a' }, ['whatsapp']],
    ]);
  });
});
