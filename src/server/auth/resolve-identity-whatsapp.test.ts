import { beforeEach, describe, expect, it, vi } from 'vitest';

// The gateway calls these WhatsApp routes with its server token; without an
// allowlist entry the bearer is ignored and the handler never sees serverId.
const mocks = vi.hoisted(() => ({
  registry: vi.fn(),
  getCoreDb: vi.fn(),
  getDb: vi.fn(),
  getSession: vi.fn(),
  decryptToken: vi.fn(),
}));
vi.mock('$env/dynamic/private', () => ({
  env: { AUTH_DISABLED: 'false', GATEWAY_TURSO_FALLBACK: 'false' },
}));
vi.mock('$server/db/pg-client', () => ({ getCoreDb: mocks.getCoreDb }));
vi.mock('$server/db/client', () => ({ getDb: mocks.getDb }));
vi.mock('$server/auth/crypto', () => ({ decryptToken: mocks.decryptToken }));
vi.mock('$server/supabase', () => ({
  supabaseServer: () => ({ auth: { getSession: mocks.getSession } }),
  supabaseAdmin: vi.fn(),
}));
vi.mock('$server/auth/supabase-bridge.runtime', () => ({
  resolveSupabaseUser: vi.fn(),
  resolveSupabaseTenant: vi.fn(),
}));
vi.mock('$server/services/rbac.service', () => ({ resolveCapabilities: vi.fn() }));

import { resolveIdentity } from './resolve-identity';

const ORG = '10000000-0000-4000-8000-000000000001';
const GATEWAY = '20000000-0000-4000-8000-000000000001';
const legacyDb = {};
let token = '';
let sequence = 0;

function eventFor(path: string) {
  const url = new URL(`https://hub.test${path}`);
  const headers = new Headers({
    'content-type': 'application/json',
    'x-minion-server-id': GATEWAY,
    authorization: `Bearer ${token}`,
  });
  return {
    url,
    request: new Request(url, { method: 'POST', headers, body: '{}' }),
    route: { id: path },
    cookies: { get: vi.fn(), getAll: () => [], delete: vi.fn() },
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  token = `synthetic-wa-token-${++sequence}`;
  mocks.registry.mockResolvedValue([
    { id: GATEWAY, orgId: ORG, legacyServerId: null, token: `sealed:${token}`, tokenIv: 'iv' },
  ]);
  mocks.getCoreDb.mockReturnValue({ select: () => ({ from: mocks.registry }) });
  mocks.getDb.mockReturnValue(legacyDb);
  mocks.decryptToken.mockImplementation((sealed: string) => sealed.slice('sealed:'.length));
  mocks.getSession.mockResolvedValue({ data: { session: null }, error: null });
});

describe.each([
  '/api/gateway/whatsapp/claim',
  '/api/gateway/whatsapp/logout-alert',
  '/api/gateway/custody',
  '/api/gateway/whatsapp/credential-replica',
  '/api/gateway/operations',
])('gateway token on %s', (path) => {
  it('is admitted as the gateway (serverId + its org), not as a browser session', async () => {
    expect(await resolveIdentity(eventFor(path) as never)).toEqual({
      bypassGate: true,
      locals: { serverId: GATEWAY, tenantCtx: { db: legacyDb, tenantId: ORG } },
    });
    expect(mocks.getSession).not.toHaveBeenCalled();
  });
});

describe('WhatsApp S1 transport handoff', () => {
  it('selects scoped authentication only on the message ingest route', async () => {
    const ingest = eventFor('/api/messages/ingest');
    ingest.request.headers.set('x-minion-ledger-protocol', 'whatsapp-s1');
    expect(await resolveIdentity(ingest as never)).toEqual({ locals: {}, bypassGate: true });
    expect(mocks.registry).not.toHaveBeenCalled();
    expect(mocks.getSession).not.toHaveBeenCalled();

    const claim = eventFor('/api/gateway/whatsapp/claim');
    claim.request.headers.set('x-minion-ledger-protocol', 'whatsapp-s1');
    expect(await resolveIdentity(claim as never)).toEqual({
      bypassGate: true,
      locals: { serverId: GATEWAY, tenantCtx: { db: legacyDb, tenantId: ORG } },
    });
  });
});
