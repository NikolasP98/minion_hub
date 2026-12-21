import { afterEach, beforeEach, expect, vi } from 'vitest';
import type { RequestHandler } from '@sveltejs/kit';

const fixture = vi.hoisted(() => ({
  profileId: '00000000-0000-4000-8000-000000000001',
  orgId: '00000000-0000-4000-8000-000000000002',
  serverId: '00000000-0000-4000-8000-000000000003',
  sharedOwnerId: '00000000-0000-4000-8000-000000000004',
  sharedIdentityId: '00000000-0000-4000-8000-000000000005',
  vaultTable: vi.fn().mockName('Supabase vault/grant table'),
  legacyVaultRead: vi.fn().mockName('legacy vault read'),
  openSecret: vi.fn().mockName('Supabase vault decryption'),
  decryptAdc: vi.fn().mockName('legacy ADC decryption'),
  providerFetch: vi.fn().mockName('provider fetch'),
  storageWrite: vi.fn().mockName('storage write'),
}));

vi.mock('$server/auth/authorize', () => ({
  isGatewayOrgMember: vi.fn().mockResolvedValue(true),
}));
vi.mock('$server/supabase', () => ({
  supabaseAdmin: () => ({ from: fixture.vaultTable }),
}));
vi.mock('$env/dynamic/private', () => ({
  env: { GOOGLE_CLIENT_ID: 'fixture-client', GOOGLE_CLIENT_SECRET: 'fixture-secret' },
}));
vi.mock('@minion-stack/db/pg', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@minion-stack/db/pg')>()),
  openSecret: fixture.openSecret,
}));
vi.mock('$server/services/identity-secrets', async (importOriginal) => ({
  ...(await importOriginal<typeof import('$server/services/identity-secrets')>()),
  decryptAdc: fixture.decryptAdc,
}));

const writes = {
  insert: fixture.storageWrite,
  update: fixture.storageWrite,
  upsert: fixture.storageWrite,
  delete: fixture.storageWrite,
};

function vaultQuery(table: string) {
  let profileId: string = fixture.profileId;
  const rows =
    table === 'identity_subscriptions'
      ? [{ identity_id: fixture.sharedIdentityId }]
      : table === 'user_identities'
        ? [{ id: fixture.sharedIdentityId, user_id: fixture.sharedOwnerId }]
        : [{ id: fixture.sharedOwnerId, display_name: 'Fixture owner' }];

  return Object.assign(Promise.resolve({ data: rows }), {
    ...writes,
    select() {
      return this;
    },
    eq(column: string, value: string) {
      if (column === 'id' || column === 'user_id') profileId = value;
      return this;
    },
    in() {
      return this;
    },
    async maybeSingle() {
      if (table === 'profiles') return { data: { id: profileId } };
      if (table === 'user_identities') {
        return {
          data: {
            external_id:
              profileId === fixture.sharedOwnerId ? 'shared@fixture.test' : 'own@fixture.test',
            secret_ciphertext: 'fixture-ciphertext',
            secret_iv: 'fixture-iv',
          },
        };
      }
      throw new Error(`Unexpected single-row fixture query: ${table}`);
    },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  fixture.vaultTable.mockImplementation(vaultQuery);
  fixture.openSecret.mockReturnValue(JSON.stringify({ refresh_token: 'fixture-refresh' }));
  fixture.providerFetch.mockRejectedValue(new Error('Unexpected provider request'));
  vi.stubGlobal('fetch', fixture.providerFetch);
});

afterEach(() => vi.unstubAllGlobals());

export function gatewayBrokerRequest(path: string): Parameters<RequestHandler>[0] {
  const url = new URL(path, 'https://hub.fixture.test');
  url.searchParams.set('userId', fixture.profileId);
  url.searchParams.set('orgId', fixture.orgId);
  const request = new Request(url, { headers: { authorization: 'Bearer fixture-gateway-token' } });
  return {
    url,
    request,
    locals: {
      serverId: fixture.serverId,
      tenantCtx: {
        tenantId: fixture.orgId,
        db: { ...writes, select: fixture.legacyVaultRead },
      },
    },
  } as unknown as Parameters<RequestHandler>[0];
}

export async function expectRetiredGoogleBroker(response: Response): Promise<void> {
  expect.soft(response.status).toBe(503);
  expect.soft(response.headers.get('location')).toBeNull();
  expect.soft(response.headers.get('cache-control')).toBe('no-store');
  expect.soft(await response.json()).toEqual({ error: 'Google Workspace is unavailable.' });
  expect.soft(fixture.vaultTable).not.toHaveBeenCalled();
  expect.soft(fixture.legacyVaultRead).not.toHaveBeenCalled();
  expect.soft(fixture.openSecret).not.toHaveBeenCalled();
  expect.soft(fixture.decryptAdc).not.toHaveBeenCalled();
  expect.soft(fixture.providerFetch).not.toHaveBeenCalled();
  expect.soft(fixture.storageWrite).not.toHaveBeenCalled();
}
